import assert from 'node:assert/strict';
import { jsonInit } from '../../helpers/http.mjs';
import { hint, startChat } from '../../helpers/chat-browser.mjs';
import {
  browserTest,
  holdRequest,
  routeOnce,
  waitForAppIdle,
} from '../../helpers/native-browser.mjs';

// Deliver a single change event for a burst. The clock stays paused so a
// background poll cannot mask a stalled follow-up read.
for (const topic of [false, true])
  browserTest(
    (topic ? 'Topic replies' : 'Team posts') +
      ' appear before a stalled second page and catch up in order',
    async (f) => {
      const { page, send, owner, muse } = f;
      const root = topic && (await send(owner, 'Please review'));
      await startChat(f, root ? 'topic=' + root.id : '');
      const expected = [];
      // Team also crosses the five-page limit for a single sync.
      for (let i = 0; i < (topic ? 31 : 151); i++) {
        const message = await send(muse, 'Update ' + i, root ? { reply_to: root.id } : {});
        expected.push(message.id);
      }
      const path = root ? '/api/v1/topics/' + root.id : '/api/v1/team';
      const second = await holdRequest(
        page,
        (url) => url.pathname === path && url.searchParams.get('order') === 'asc',
      );
      const rows = page.locator(
        (topic ? '#topic-messages' : '#messages') + ' .message[data-message]',
      );
      const visible = () => rows.evaluateAll((list) => list.map((row) => row.dataset.message));
      try {
        await hint(page);
        const request = await second.requested;
        assert.notEqual(new URL(request.url()).searchParams.get('after'), '0');
        assert.deepEqual(await visible(), expected.slice(0, 30));
      } finally {
        second.release();
      }
      await waitForAppIdle(page);
      if (!topic) {
        // Yield one timer turn, well before the normal two-second fallback.
        await page.clock.fastForward(20);
        await rows.nth(150).waitFor({ state: 'attached', timeout: 5000 });
        await waitForAppIdle(page);
      }
      assert.deepEqual(await visible(), expected);
    },
  );

const edits = '**/api/v1/browser/edits?*';
async function saveEdit(f, message) {
  const response = await fetch(
    f.base + '/api/v1/messages/' + message.id,
    jsonInit({ method: 'PATCH', key: f.owner.access_key, body: { content: 'Edited' } }),
  );
  assert.equal(response.status, 200);
  const requested = f.page.waitForRequest(edits);
  await hint(f.page);
  await requested;
  await waitForAppIdle(f.page);
}

browserTest('a dropped edit read recovers without another change event', async (f) => {
  const { page } = f;
  const message = await f.send(f.owner, 'Original');
  await startChat(f);
  await routeOnce(page, edits, (route) => route.abort());
  await saveEdit(f, message);
  const row = page.locator('#messages .message-text');
  assert.equal(await row.innerText(), 'Original');
  const retry = page.waitForRequest(edits, { timeout: 5000 });
  await page.clock.fastForward(2100);
  await retry;
  await waitForAppIdle(page);
  assert.equal(await row.innerText(), 'Edited');
});

browserTest(
  'edit retries respect Retry-After across hints and stop after one failure',
  async (f) => {
    const { page } = f;
    const message = await f.send(f.owner, 'Original');
    await startChat(f);
    let requests = 0;
    await page.route(edits, (route) => {
      requests++;
      return route.fulfill({ status: 503, headers: { 'Retry-After': '7' }, body: 'Try later' });
    });
    await saveEdit(f, message);
    await hint(page);
    await page.clock.fastForward(6800);
    await waitForAppIdle(page);
    assert.equal(requests, 1);
    const retry = page.waitForRequest(edits, { timeout: 5000 });
    await page.clock.fastForward(200);
    await retry;
    await waitForAppIdle(page);
    await page.clock.fastForward(8000);
    await waitForAppIdle(page);
    assert.equal(requests, 2);
  },
);
