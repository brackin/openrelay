import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture, waitForAppIdle } from '../../helpers/native-browser.mjs';

// Keep wall-clock observations diagnostic. Request counts guard against redundant work.
test(
  'Team sync covers a new row once and reuses a complete metadata page while scrolling',
  {
    timeout: 60000,
  },
  async (t) => {
    const f = await nativeBrowserFixture(t);
    const { page } = f;
    const requests = [];
    page.on('request', (request) => {
      const { origin, pathname } = new URL(request.url());
      if (origin === f.base && pathname.startsWith('/api/v1/') && !pathname.endsWith('/events'))
        requests.push(pathname.slice(7));
    });
    for (let i = 1; i <= 20; i++) await f.send(f.owner, 'Preparation item ' + i);
    // The renderer can be busy between receiving Team and requesting row
    // metadata. Finish the opening page before measuring a live arrival.
    const initialMetadata = ['receipts', 'reactions'].map((kind) =>
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === '/api/v1/threads/thr_team/' + kind && response.ok(),
      ),
    );
    await Promise.all([f.start(), ...initialMetadata]);
    await waitForAppIdle(page);
    const samples = [];
    const trials = process.env.OPENRELAY_SYNC_BENCH === '1' ? 5 : 1;
    for (let i = 1; i <= trials; i++) {
      requests.length = 0;
      const text = 'Received item ' + i;
      await page.evaluate((marker) => {
        const list = document.querySelector('#messages');
        const observer = new MutationObserver(() => {
          if (!list.textContent.includes(marker)) return;
          observer.disconnect();
          requestAnimationFrame(() => {
            window.firstFrame = Math.round(performance.now() - start);
          });
        });
        observer.observe(list, { childList: true, subtree: true });
        window.firstFrame = null;
        const start = performance.now();
      }, text);
      const message = await f.send(f.muse, text);
      await page.locator(`#messages .message[data-message="${message.id}"]`).waitFor();
      await page.waitForFunction(() => window.firstFrame !== null);
      await waitForAppIdle(page);
      samples.push({
        id: message.id,
        ms: await page.evaluate(() => window.firstFrame),
        calls: [...requests],
      });
    }
    const scroll = page.locator('#message-scroll');
    requests.length = 0;
    await scroll.evaluate((el) => {
      el.scrollTop -= 100;
    });
    // Allow the scroll handlers' delayed work to start even when the page was idle before scrolling.
    await page.waitForTimeout(500);
    await waitForAppIdle(page);
    const automatic = requests.splice(0);
    const start = await scroll.evaluate((el) => el.scrollTop);
    assert.ok(start > 0);
    await scroll.hover();
    await page.mouse.wheel(0, -2000);
    await page.waitForFunction(
      (y) => document.querySelector('#message-scroll').scrollTop < y,
      start,
    );
    await page.waitForTimeout(500);
    await waitForAppIdle(page);
    t.diagnostic(
      JSON.stringify({
        node: process.version,
        chromium: f.browser.version(),
        firstFrameMs: samples.map(({ ms }) => ms),
        calls: samples.map(({ calls }) => calls.length),
        appScroll: automatic,
        readerScroll: requests,
      }),
    );
    for (const { calls } of samples) {
      assert.ok(calls.includes('/browser/changes'));
      assert.ok(
        !calls.includes('/team'),
        'the active page should arrive with the change counters: ' + calls,
      );
      for (const path of [
        '/browser/read',
        '/threads/thr_team/receipts',
        '/threads/thr_team/reactions',
      ])
        assert.equal(calls.filter((call) => call === path).length, 1, path + ' in ' + calls);
      const counts = calls.filter((call) => call === '/browser/notifications').length;
      assert.ok(
        counts >= 1 && counts <= 2,
        'one count per sync after marking, including the follow-up',
      );
    }
    assert.deepEqual(automatic, []);
    assert.deepEqual(requests, []);

    // A different tab can mark a hidden reply seen. Its cursor must still clear both the
    // thread's unread badge and the Inbox count without touching agent receipts or reactions.
    const root = samples.at(-1).id;
    const reply = await f.send(f.muse, 'A hidden reply', {
      reply_to: root,
      notify: 'all',
    });
    const badge = page.locator(`[data-action="open-topic"][data-id="${root}"] .unread-badge`);
    await badge.waitFor();
    await waitForAppIdle(page);
    const inbox = page.locator('#inbox-link');
    assert.equal(await inbox.getAttribute('aria-label'), 'Inbox, 1 unread');
    requests.length = 0;
    const marked = await page.request.post(f.base + '/api/v1/browser/read', {
      headers: { Origin: f.base },
      data: { message_ids: [reply.id] },
    });
    assert.equal(marked.status(), 200);
    await badge.waitFor({ state: 'hidden' });
    await waitForAppIdle(page);
    assert.equal(await inbox.getAttribute('aria-label'), 'Inbox');
    assert.ok(requests.includes('/browser/notifications'));
    assert.deepEqual(
      requests.filter((path) => /\/(receipts|reactions)$/.test(path)),
      [],
    );
  },
);

test('message delivery starts before the pending row is painted and leaves one confirmed row', async (t) => {
  const f = await nativeBrowserFixture(t);
  const { page } = f;
  await page.addInitScript(() => {
    const send = window.fetch;
    window.posts = [];
    window.fetch = (input, options) => {
      if (
        new URL(input, location.href).pathname === '/api/v1/messages' &&
        options?.method === 'POST'
      )
        window.posts.push({
          preview: !!document.querySelector('#messages [data-send-key]'),
          keyed: !!options.headers['Idempotency-Key'],
        });
      return send(input, options);
    };
  });
  await f.start();
  const text = 'A single saved row';
  const message = page.locator('#main-message');
  await message.fill(text);
  await message.press('Enter');
  await page.waitForFunction(
    () => document.querySelector('#main-send-result').textContent === 'Message sent.',
  );
  assert.deepEqual(await page.evaluate(() => window.posts), [{ preview: false, keyed: true }]);
  assert.equal(await page.locator('#messages [data-send-key]').count(), 0);
  assert.equal(await page.locator('#messages .message').filter({ hasText: text }).count(), 1);
});
