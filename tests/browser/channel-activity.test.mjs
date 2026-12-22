import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unread, waitForUnread } from '../helpers/chat-browser.mjs';
import { nativeBrowserFixture as fixture, waitForAppIdle } from '../helpers/native-browser.mjs';

const dot = (page) => page.locator('#random-link .conversation-unread');
const randomChannel = (items) => items.find((item) => item.thread_id === 'thr_random');

test(
  'opening a channel marks its shown messages seen; a hidden reply keeps it unread until its thread opens',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const root = await f.send(f.muse.token.token, 'A topic with unread replies', {
      thread_id: 'thr_random',
    });
    const reply = await f.send(f.muse.token.token, 'This reply is still hidden', {
      thread_id: 'thr_random',
      reply_to: root.id,
    });
    await f.start();
    await dot(page).waitFor();
    await page.locator('#random-link').click();
    await page.locator(`#messages .message[data-message="${root.id}"]`).waitFor();
    await waitForUnread(
      f,
      (items) => {
        const value = randomChannel(items);
        return value?.unread_count === 1 && value.first_unread_message_id === reply.id;
      },
      'the shown root is seen',
    );
    await page.locator(`[data-action="open-topic"][data-id="${root.id}"] .unread-badge`).waitFor();
    assert.equal(await dot(page).count(), 1, 'the hidden reply keeps the channel unread');
    await page.locator(`[data-action="open-topic"][data-id="${root.id}"]`).click();
    await page.locator(`#topic-messages .message[data-message="${reply.id}"]`).waitFor();
    await dot(page).waitFor({ state: 'hidden' });
    assert.equal(randomChannel(await unread(f)), undefined);
    await page.locator('#team-link').click();
    await waitForAppIdle(page);
    await page.reload();
    await waitForAppIdle(page);
    assert.equal(await dot(page).count(), 0, 'seen state survives reload');
    const refresh = page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/v1/browser/unread',
    );
    await f.send(f.owner.access_key, 'My own later post', { thread_id: 'thr_random' });
    await refresh;
    await waitForAppIdle(page);
    assert.equal(await dot(page).count(), 0, 'own posts are never unread');
    const later = await f.send(f.muse.token.token, 'A new root while away', {
      thread_id: 'thr_random',
    });
    await dot(page).waitFor();
    await page.locator('#random-link').click();
    await page.locator(`#messages .message[data-message="${later.id}"]`).waitFor();
    await dot(page).waitFor({ state: 'hidden' });
    assert.equal(f.app.database.prepare('SELECT COUNT(*) AS n FROM message_reads').get().n, 0);
    assert.equal(
      f.app.database
        .prepare('SELECT COUNT(*) AS n FROM deliveries WHERE acked_at IS NOT NULL')
        .get().n,
      0,
    );
  },
);

test('failed and superseded channel loads mark nothing seen', { timeout: 45000 }, async (t) => {
  const f = await fixture(t),
    { page } = f;
  const root = await f.send(f.muse.token.token, 'A new root in Random', {
    thread_id: 'thr_random',
  });
  await f.start();
  await dot(page).waitFor();
  const path = '**/api/v1/threads/thr_random/topics?*';
  await page.route(path, (route) =>
    route.fulfill({ status: 503, json: { error: { message: 'Try again later' } } }),
  );
  await page.locator('#random-link').click();
  await page.getByText('Messages couldn’t be loaded. Use Retry to try again.').waitFor();
  assert.equal(await dot(page).count(), 1, 'a failed load marks nothing seen');
  await page.unroute(path);
  await page.locator('#team-link').click();
  await waitForAppIdle(page);
  let requested, release;
  const started = new Promise((resolve) => {
      requested = resolve;
    }),
    held = new Promise((resolve) => {
      release = resolve;
    });
  await page.route(
    path,
    async (route) => {
      const response = await route.fetch();
      requested();
      await held;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  try {
    await page.locator('#random-link').click();
    await started;
    await page.locator('#team-link').click();
    await page.waitForFunction(
      () => document.querySelector('#thread-title').textContent === 'Team',
    );
    release();
    await waitForAppIdle(page);
    assert.equal(await dot(page).count(), 1, 'a superseded load marks nothing seen');
    assert.equal(randomChannel(await unread(f)).first_unread_message_id, root.id);
  } finally {
    release();
  }
  await page.locator('#random-link').click();
  await dot(page).waitFor({ state: 'hidden' });
});
