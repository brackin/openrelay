import { seedProjectChannel } from '../../helpers/project-channel.mjs';
import assert from 'node:assert/strict';
import { unread, waitForUnread } from '../../helpers/chat-browser.mjs';
import {
  browserTest,
  holdRequest,
  waitForAppIdle,
  topicButton,
} from '../../helpers/native-browser.mjs';

const dot = (page) =>
  page.locator('#custom-channels [data-id="thr_channel_projects"] .conversation-unread');
const projectChannel = (items) => items.find((item) => item.thread_id === 'thr_channel_projects');

async function assertReplyDot(page, root, label) {
  const badge = topicButton(page, root).getByRole('img', { name: label, exact: true });
  await badge.waitFor();
  assert.equal(await topicButton(page, root).getAttribute('title'), label);
  assert.equal(await badge.textContent(), '');
  assert.deepEqual(
    await badge.evaluate((element) => [
      element.offsetWidth,
      element.offsetHeight,
      getComputedStyle(element).borderRadius,
    ]),
    [7, 7, '50%'],
  );
}

browserTest(
  'a click on the unread dot opens the thread even if another tab clears it mid-click',
  async ({ page, base, send, owner, muse, start }) => {
    const root = await send(owner, 'Release discussion');
    const reply = await send(muse, 'Ready for review', { reply_to: root.id });
    await start();
    const trigger = topicButton(page, root);
    const dot = trigger.locator('.unread-badge');
    const box = await dot.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    const marked = await page.request.post(base + '/api/v1/browser/read', {
      headers: { Origin: base },
      data: { message_ids: [reply.id] },
    });
    assert.ok(marked.ok());
    await dot.waitFor({ state: 'detached' });
    await page.mouse.up();
    await page.locator('#topic-messages .message').waitFor();
    assert.equal(await trigger.getAttribute('title'), null);
  },
);

browserTest(
  'opening a channel marks its shown messages seen; a hidden reply keeps it unread until its thread opens',
  async (f) => {
    seedProjectChannel(f.app.database);
    const { page } = f;
    const root = await f.send(f.muse, 'A topic with unread replies', {
      thread_id: 'thr_channel_projects',
    });
    const reply = await f.send(f.muse, 'This reply is still hidden', {
      thread_id: 'thr_channel_projects',
      reply_to: root.id,
    });
    await f.start();
    await dot(page).waitFor();
    assert.equal(await dot(page).getAttribute('aria-label'), 'New messages');
    assert.equal(await page.locator('#team-link .conversation-unread').count(), 0);
    await page.locator('#custom-channels [data-id="thr_channel_projects"]').click();
    await page.locator(`#messages .message[data-message="${root.id}"]`).waitFor();
    await waitForUnread(
      f,
      (items) => {
        const value = projectChannel(items);
        return (
          value?.unread_count === 1 &&
          value.first_unread_message_id === reply.id &&
          value.latest_unread_seq === reply.seq
        );
      },
      'the shown root is seen',
    );
    assert.equal(
      await page.locator('#messages .message.is-unread-boundary').getAttribute('data-message'),
      root.id,
    );
    assert.equal(
      await page.locator('#messages .message').count(),
      1,
      'replies stay out of the channel',
    );
    assert.equal(await dot(page).count(), 1, 'the hidden reply keeps the channel unread');
    // The opening page counted both root and reply. The seen mark updates
    // the dot’s description without waiting for a reload.
    await assertReplyDot(page, root, '1 unread message in this thread');
    await page.reload();
    await assertReplyDot(page, root, '1 unread message in this thread');
    assert.equal(await page.locator('#messages .message.is-unread-boundary').count(), 0);
    await f.send(f.muse, 'A second hidden reply', {
      thread_id: root.thread_id,
      reply_to: root.id,
    });
    await assertReplyDot(page, root, '2 unread messages in this thread');
    await topicButton(page, root).click();
    await page.locator(`#topic-messages .message[data-message="${reply.id}"]`).waitFor();
    await dot(page).waitFor({ state: 'hidden' });
    await topicButton(page, root).locator('.unread-badge').waitFor({ state: 'detached' });
    assert.equal(projectChannel(await unread(f)), undefined);
    await page.locator('#team-link').click();
    await waitForAppIdle(page);
    await page.reload();
    await waitForAppIdle(page);
    assert.equal(await dot(page).count(), 0, 'seen state survives reload');
    const refresh = page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/v1/browser/unread',
    );
    await f.send(f.owner, 'My own later post', { thread_id: 'thr_channel_projects' });
    await refresh;
    await waitForAppIdle(page);
    assert.equal(await dot(page).count(), 0, 'own posts are never unread');
    const later = await f.send(f.muse, 'A new root while away', {
      thread_id: 'thr_channel_projects',
    });
    await dot(page).waitFor();
    await page.locator('#custom-channels [data-id="thr_channel_projects"]').click();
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

browserTest('failed and superseded channel loads mark nothing seen', async (f) => {
  seedProjectChannel(f.app.database);
  const { page } = f;
  const root = await f.send(f.muse, 'A new root in Projects', {
    thread_id: 'thr_channel_projects',
  });
  await f.start();
  await dot(page).waitFor();
  const path = '**/api/v1/threads/thr_channel_projects/topics?*';
  await page.route(path, (route) =>
    route.fulfill({ status: 503, json: { error: { message: 'Try again later' } } }),
  );
  await page.locator('#custom-channels [data-id="thr_channel_projects"]').click();
  await page.getByText('Messages couldn’t be loaded. Use Retry to try again.').waitFor();
  assert.equal(await dot(page).count(), 1, 'a failed load marks nothing seen');
  await page.unroute(path);
  await page.locator('#team-link').click();
  await waitForAppIdle(page);
  const { requested: started, release } = await holdRequest(page, path, { afterFetch: true });
  try {
    await page.locator('#custom-channels [data-id="thr_channel_projects"]').click();
    await started;
    await page.locator('#team-link').click();
    await page.waitForFunction(
      () => document.querySelector('#thread-title').textContent === 'Team',
    );
    release();
    await waitForAppIdle(page);
    assert.equal(await dot(page).count(), 1, 'a superseded load marks nothing seen');
    assert.equal(projectChannel(await unread(f)).first_unread_message_id, root.id);
  } finally {
    release();
  }
  await page.locator('#custom-channels [data-id="thr_channel_projects"]').click();
  await dot(page).waitFor({ state: 'hidden' });
});
