import assert from 'node:assert/strict';
import { browserTest, waitForAppIdle } from '../../helpers/native-browser.mjs';
import { sendWithEnter } from '../../helpers/chat-browser.mjs';

// A proxy can lose a change without closing the connection. Preserve ready
// and heartbeat events so the browser considers this stream healthy.
browserTest(
  'a recently sent DM finds its reply even when the change frame never arrives',
  { timeout: 50000 },
  async (f, t) => {
    const { page, muse } = f;
    await page.addInitScript(() => {
      window.EventSource = class extends EventSource {
        addEventListener(event, listener, options) {
          if (event === 'change') return;
          if (event === 'ready')
            super.addEventListener(event, () => {
              window.streamReady = true;
            });
          return super.addEventListener(event, listener, options);
        }
      };
    });
    await f.start();
    await page.waitForFunction(() => window.streamReady);
    await page.locator('#new-dm').click();
    await page.locator('#dm-person').selectOption(muse.principal.id);
    await page.locator('#dm-person').press('Meta+Enter');
    await page.waitForFunction(
      (name) => document.querySelector('#thread-title').textContent === name,
      muse.principal.name,
    );
    await waitForAppIdle(page);
    await page.locator('#main-message').fill('Any update?');
    const sent = await sendWithEnter(page, '#main-message');
    await waitForAppIdle(page);
    const started = performance.now();
    const reply = await f.send(muse, 'Here is the update.', {
      thread_id: sent.thread_id,
      reply_to: sent.id,
    });
    const row = page.locator('#messages .message[data-message="' + reply.id + '"]');
    await row.waitFor({ timeout: 38000 });
    const elapsed = Math.round(performance.now() - started);
    t.diagnostic('Reply visible after a silent stream gap in ' + elapsed + ' ms');
    assert.ok(elapsed < 5000);
    assert.equal(await row.count(), 1);
    await waitForAppIdle(page);
    let polls = 0;
    page.on('request', (req) => {
      if (new URL(req.url()).pathname === '/api/v1/browser/changes') polls++;
    });
    await page.waitForTimeout(2400);
    assert.equal(polls, 0, 'The active check stopped after the reply appeared.');
  },
);

browserTest(
  'A healthy stream can recover a stalled snapshot when a new message arrives',
  async ({ page, app, start, send, muse }, t) => {
    await start();
    await waitForAppIdle(page);
    const started = Promise.withResolvers();
    let requests = 0;
    app.server.prependListener('request', (request, response) => {
      if (request.url !== '/api/v1/browser/changes' || ++requests !== 1) return;
      response.end = () => response;
      started.resolve();
    });
    const first = await send(muse, 'One update before the stall');
    await started.promise;
    const before = performance.now();
    const second = await send(muse, 'Another while the request is stuck');
    await page
      .locator('#messages .message[data-message="' + second.id + '"]')
      .waitFor({ timeout: 27000 });
    const elapsed = Math.round(performance.now() - before);
    t.diagnostic('Second arrival visible after ' + elapsed + ' ms, reads ' + requests);
    assert.equal(
      await page.locator('#messages .message[data-message="' + first.id + '"]').count(),
      1,
    );
    assert.ok(elapsed < 5000);
  },
);
