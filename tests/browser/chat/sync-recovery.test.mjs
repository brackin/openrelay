import assert from 'node:assert/strict';
import { sendWithEnter } from '../../helpers/chat-browser.mjs';
import { browserTest, topicButton, waitForAppIdle } from '../../helpers/native-browser.mjs';

// Keep requests and the server real. Control when the invalidations arrive
// and advance just the browser clock, so the assertions use no latency budget.
async function startChat({ page, start }) {
  const now = Date.now();
  await page.clock.install({ time: new Date(now) });
  await page.clock.pauseAt(new Date(now + 5000));
  await page.addInitScript(() => {
    window.EventSource = class extends EventTarget {
      constructor() {
        super();
        window.stream = this;
      }
      close() {}
    };
  });
  await start();
  await hint(page, 'ready');
  await waitForAppIdle(page);
}
async function hint(page, event = 'change') {
  await page.evaluate((event) => window.stream.dispatchEvent(new Event(event)), event);
  await page.clock.fastForward(20);
}
async function ask(page) {
  await page.locator('#main-message').fill('Can you check this?');
  const sent = await sendWithEnter(page, '#main-message');
  await waitForAppIdle(page);
  return sent;
}
function stallFirst(app, path) {
  const reached = Promise.withResolvers();
  let requests = 0;
  app.server.prependListener('request', (request, response) => {
    if (request.url.split('?')[0] !== path || ++requests !== 1) return;
    response.end = () => response;
    reached.resolve();
  });
  return { reached: reached.promise, requests: () => requests };
}
async function visibility(page, hidden) {
  await page.evaluate((hidden) => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

browserTest(
  'a stuck snapshot from before the tab was hidden cannot delay a foreground reply',
  async (f) => {
    const { page, app, muse, send } = f;
    await startChat(f);
    await page.locator('#new-dm').click();
    await page.locator('#dm-person').selectOption(muse.principal.id);
    await page.locator('#dm-person').press('Meta+Enter');
    await page.waitForFunction(
      () => document.querySelector('#thread-title').textContent === 'Muse',
    );
    await waitForAppIdle(page);
    const sent = await ask(page);
    const held = stallFirst(app, '/api/v1/browser/changes');
    await hint(page);
    await held.reached;
    await visibility(page, true);
    await page.clock.fastForward(1400);
    const reply = await send(muse, 'Replied while hidden', {
      thread_id: sent.thread_id,
      reply_to: sent.id,
    });
    assert.equal(held.requests(), 1);
    await visibility(page, false);
    await waitForAppIdle(page);
    assert.equal(
      await page.locator('#messages .message[data-message="' + reply.id + '"]').count(),
      1,
    );
  },
);

browserTest('a stalled Team count for an awaited reply gets one fresh read', async (f) => {
  const { page, app, muse, send } = f;
  await startChat(f);
  const sent = await ask(page);
  const held = stallFirst(app, '/api/v1/threads/thr_team/topics/status');
  await send(muse, 'Here is the answer', { reply_to: sent.id });
  await hint(page);
  await held.reached;
  await page.clock.fastForward(1300);
  await waitForAppIdle(page);
  assert.equal(held.requests(), 2);
  assert.equal(await topicButton(page, sent).locator('.reply-count-label').innerText(), '1 reply');
});

// A second hint arrives while the first snapshot is in flight.
async function queueDuringRead(page, failure, failTwice = false) {
  const arrived = Promise.withResolvers();
  const fail = Promise.withResolvers();
  let requests = 0;
  await page.route('**/api/v1/browser/changes', async (route) => {
    requests++;
    if (failTwice && requests === 2) {
      await hint(page);
      return route.fulfill(failure);
    }
    if (requests !== 1) return route.continue();
    arrived.resolve();
    await fail.promise;
    await route.fulfill(failure);
  });
  await hint(page);
  await arrived.promise;
  await hint(page);
  fail.resolve();
  await waitForAppIdle(page);
  return () => requests;
}

async function advanceToRetry(page, ms) {
  const request = page.waitForRequest('**/api/v1/browser/changes', { timeout: 5000 });
  await page.clock.fastForward(ms);
  await request;
  await waitForAppIdle(page);
}

browserTest('a queued change can take over one transiently failed snapshot', async (f) => {
  const { page, muse, send } = f;
  await startChat(f);
  const reply = await send(muse, 'A new update');
  const requests = await queueDuringRead(page, {
    status: 503,
    json: { error: { message: 'One failure' } },
  });
  await advanceToRetry(page, 20);
  assert.equal(requests(), 2);
  assert.equal(
    await page.locator('#messages .message[data-message="' + reply.id + '"]').count(),
    1,
  );
});

browserTest('a second 503 with another queued hint still backs off', async (f) => {
  await startChat(f);
  const { page } = f;
  const requests = await queueDuringRead(
    page,
    { status: 503, json: { error: { message: 'Unavailable' } } },
    true,
  );
  await advanceToRetry(page, 20);
  await page.clock.fastForward(7000);
  assert.equal(requests(), 2);
  await advanceToRetry(page, 1100);
  assert.equal(requests(), 3);
});

for (const [status, seconds] of [
  [429, 4],
  [503, 7],
])
  browserTest(
    'queued changes respect ' +
      (status === 429 ? 'rate limiting' : 'Retry-After on a proxy failure'),
    async (f) => {
      const { page } = f;
      await startChat(f);
      const requests = await queueDuringRead(page, {
        status,
        headers: status === 503 ? { 'Retry-After': String(seconds) } : {},
        body: '<html>Try again later</html>',
      });
      await hint(page);
      await page.clock.fastForward(seconds * 1000 - 100);
      await waitForAppIdle(page);
      assert.equal(requests(), 1);
      await advanceToRetry(page, 100);
      assert.equal(requests(), 2);
    },
  );
