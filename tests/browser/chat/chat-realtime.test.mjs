import assert from 'node:assert/strict';
import { browserTest, holdRequest, waitForAppIdle } from '../../helpers/native-browser.mjs';

browserTest(
  'a healthy native stream delivers messages, receipts and reactions without periodic refresh',
  { timeout: 30000 },
  async (f) => {
    const { page } = f;
    await page.clock.install();
    await page.addInitScript(() => {
      const Source = window.EventSource;
      window.liveFrames = [];
      window.EventSource = class extends Source {
        constructor(...args) {
          super(...args);
          for (const event of ['ready', 'change'])
            this.addEventListener(event, () => window.liveFrames.push(event));
        }
      };
    });
    const own = await f.send(f.owner, 'An update waiting for an agent to read');
    let probes = 0;
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/v1/browser/changes') probes++;
    });
    await f.start();
    await page.waitForFunction(() => window.liveFrames.includes('ready'));
    await waitForAppIdle(page);
    const baseline = probes;
    await page.clock.fastForward(2500);
    await waitForAppIdle(page);
    assert.equal(probes, baseline, 'healthy chat does not keep the old two-second polling loop');
    const message = await f.send(f.muse, 'A live update delivered over the open connection');
    await page
      .locator(`#messages .message[data-message="${message.id}"]`)
      .waitFor({ timeout: 1800 });
    await waitForAppIdle(page);
    await f.api('/messages/' + own.id, f.muse.token.token);
    await page.waitForFunction(
      (id) => document.querySelector(`[data-receipt-message="${id}"]`)?.textContent.includes('1'),
      own.id,
      { timeout: 1800 },
    );
    const response = await fetch(f.base + '/api/v1/messages/' + own.id + '/reactions', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + f.grok.token.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ emoji: '👍' }),
    });
    assert.equal(response.status, 200);
    await page
      .locator(`#messages [data-message="${own.id}"] [data-reaction-emoji="👍"]`)
      .waitFor({ timeout: 1800 });
    assert.ok(
      await page.evaluate(
        () => window.liveFrames.filter((event) => event === 'change').length >= 3,
      ),
    );
  },
);

browserTest(
  'chat falls back to bounded refresh when the event endpoint is unavailable',
  { timeout: 30000 },
  async ({ page, start, send, muse }) => {
    await page.route('**/api/v1/browser/events?*', (route) =>
      route.fulfill({ status: 503, json: { error: { message: 'Stream unavailable' } } }),
    );
    await start();
    const message = await send(muse, 'A message delivered by the fallback');
    await page
      .locator(`#messages .message[data-message="${message.id}"]`)
      .waitFor({ timeout: 6000 });
    assert.equal(await page.locator('#workspace-error').isHidden(), true);
  },
);

browserTest(
  'opening a thread batches the visible metadata and a late change echo only checks its count',
  async (f) => {
    const { page } = f;
    const root = await f.send(f.muse, 'Group task');
    const reply = await f.send(f.muse, 'One reply', { reply_to: root.id });
    const now = Date.now();
    await page.clock.install({ time: new Date(now) });
    await page.clock.pauseAt(new Date(now + 5000));
    await page.addInitScript(() => {
      const Source = window.EventSource;
      window.EventSource = class extends Source {
        constructor(...args) {
          super(...args);
          window.echo = () => this.dispatchEvent(new MessageEvent('change'));
        }
      };
    });
    await f.start();
    const advance = async () => {
      await page.clock.fastForward(250);
      await waitForAppIdle(page);
    };
    await waitForAppIdle(page);
    await advance();
    await advance();
    const metadata = [],
      marks = [];
    page.on('request', (req) => {
      const url = new URL(req.url());
      if (url.pathname === '/api/v1/browser/read') marks.push(req.postDataJSON());
      if (/\/(receipts|reactions)$/.test(url.pathname)) metadata.push(url);
    });
    const echo = async (ignore) => {
      const probe = page.waitForResponse(
        (response) => new URL(response.url()).pathname === '/api/v1/browser/changes',
      );
      await page.evaluate(() => window.echo());
      await page.clock.fastForward(250);
      await probe;
      await waitForAppIdle(page, ignore);
    };
    const mark = await holdRequest(page, '**/api/v1/browser/read');
    try {
      await page.locator('[data-action="open-topic"][data-id="' + root.id + '"]').click();
      await page.locator('#topic-messages .message').waitFor();
      const request = await mark.requested;
      await waitForAppIdle(page, request);
      await echo(request);
      assert.equal(await page.locator('#messages .reply-count .unread-badge').count(), 1);
    } finally {
      mark.release();
    }
    await waitForAppIdle(page);
    await echo();
    await advance();
    assert.equal(await page.locator('#messages .reply-count .unread-badge').count(), 0);
    assert.deepEqual(marks, [{ topic_id: root.id, through_seq: reply.seq }]);
    for (const kind of ['receipts', 'reactions']) {
      const batches = metadata.filter((url) => url.pathname.endsWith('/' + kind));
      assert.equal(batches.length, 1, kind);
      assert.deepEqual(
        new Set(batches[0].searchParams.get('message_ids').split(',')),
        new Set([root.id, reply.id]),
      );
    }
  },
);

browserTest(
  'a dropped connection on the next page still shows messages already received',
  async (f) => {
    const { page } = f;
    const now = Date.now();
    await page.clock.install({ time: new Date(now) });
    await page.clock.pauseAt(new Date(now + 5000));
    const start = await f.send(f.owner, 'Before losing the connection');
    await f.start();
    await waitForAppIdle(page);
    const first = await f.send(f.owner, 'Delivered on the first page');
    await f.send(f.owner, 'Delivered after reconnecting');
    const cursors = [];
    await page.route('**/api/v1/team?*', async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get('order') !== 'asc') return route.continue();
      cursors.push(url.searchParams.get('after'));
      if (cursors.length === 2) return route.abort('connectionclosed');
      // Ask the real server to break this batch across two responses.
      url.searchParams.set('limit', '1');
      return route.continue({ url: url.href });
    });
    const reconnect = async () => {
      const response = page.waitForResponse('**/api/v1/browser/changes');
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await response;
      await waitForAppIdle(page);
    };
    const rows = page.locator('#messages .message');
    await reconnect();
    assert.deepEqual(cursors, [String(start.seq), String(first.seq)]);
    assert.equal(await rows.count(), 2);
    assert.match(await rows.last().innerText(), /Delivered on the first page/);
    await reconnect();
    assert.equal(cursors[2], String(first.seq));
    assert.equal(await rows.count(), 3);
    assert.match(await rows.last().innerText(), /Delivered after reconnecting/);
  },
);
