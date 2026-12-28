import { seedProjectChannel } from './project-channel.mjs';
import assert from 'node:assert/strict';
import { draftGroupPrefix } from '../../web/chat/draft-store.js';
import { nativeBrowserFixture, waitForAppIdle } from './native-browser.mjs';

// The thread can finish loading while its panel is still sliding into place.
export async function waitForTopicEntrance(page) {
  await page
    .locator('#topic-panel')
    .evaluate((panel) => Promise.all(panel.getAnimations().map((animation) => animation.finished)));
}

export async function projectChannelFixture(t) {
  const f = await nativeBrowserFixture(t);
  seedProjectChannel(f.app.database);
  await f.start();
  await f.page.locator('#custom-channels [data-id="thr_channel_projects"]').click();
  await f.page.waitForFunction(
    () => document.querySelector('#thread-title').textContent === 'Projects',
  );
  return f;
}

export async function sendWithEnter(page, selector) {
  const response = page.waitForResponse(messagePosted);
  await page.locator(selector).press('Enter');
  const result = await response;
  assert.equal(result.status(), 201);
  await page.waitForFunction((selector) => document.querySelector(selector).value === '', selector);
  return (await result.json()).message;
}

export function wakeRecipients(f, message) {
  return f.app.database
    .prepare(
      'SELECT recipient_id FROM deliveries WHERE message_seq=? AND wake_requested=1 ORDER BY recipient_id',
    )
    .all(message.seq)
    .map((row) => row.recipient_id);
}

export async function unread(f) {
  const response = await f.page.request.get(f.base + '/api/v1/browser/unread');
  assert.equal(response.status(), 200);
  return (await response.json()).conversations;
}

export async function waitForUnread(f, predicate, message) {
  const deadline = Date.now() + 8000;
  let value;
  do {
    value = await unread(f);
    if (predicate(value)) return value;
    await new Promise((done) => setTimeout(done, 100));
  } while (Date.now() < deadline);
  assert.fail(message + ': ' + JSON.stringify(value));
}

export const messagePosted = (response) =>
  response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/v1/messages';

export async function savedDrafts(page, owner) {
  return new Map(
    await page.evaluate(
      ({ id, prefix }) => {
        const drafts = JSON.parse(sessionStorage.getItem('openrelay-drafts:' + id) || '[]');
        if (Array.isArray(drafts)) return drafts;
        return Object.keys(sessionStorage)
          .filter((key) => key.startsWith(prefix))
          .flatMap((key) => JSON.parse(sessionStorage.getItem(key)));
      },
      { id: owner.principal.id, prefix: draftGroupPrefix(owner.principal.id) },
    ),
  );
}

// A sync test can pause one matching request without blocking unrelated requests,
// including a second sync on the same URL from a replacement session.
export async function holdFirst(page, matches) {
  const { promise: reached, resolve: arrived } = Promise.withResolvers();
  const { promise: outcome, resolve } = Promise.withResolvers();
  let held;
  await page.route('**/api/v1/**', async (route) => {
    const request = route.request();
    if (held || !matches(request)) return route.fallback();
    held = request;
    arrived(request);
    if (await outcome)
      await route.fulfill({
        status: 500,
        json: { error: { message: 'The replaced sync failed.' } },
      });
    else await route.continue();
  });
  return {
    reached,
    async release(fail = false) {
      const finished = page.waitForEvent('requestfinished', (request) => request === held);
      resolve(fail);
      await finished;
    },
  };
}

// Keep requests and the server real. Control when the invalidations arrive
// and advance just the browser clock, so the assertions use no latency budget.
export async function controlTime(page) {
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
}
export async function startChat({ page, start }, hash = '') {
  await controlTime(page);
  await start(hash);
  await hint(page, 'ready');
  await waitForAppIdle(page);
}
export async function hint(page, event = 'change') {
  await page.evaluate((event) => window.stream.dispatchEvent(new Event(event)), event);
  await page.clock.fastForward(20);
}
