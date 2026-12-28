import assert from 'node:assert/strict';
import {
  browserTest,
  holdRequest,
  topicButton,
  waitForAppIdle,
} from '../../helpers/native-browser.mjs';
import { hint, savedDrafts, sendWithEnter, startChat } from '../../helpers/chat-browser.mjs';

async function post(page, text) {
  await page.locator('#main-message').fill(text);
  const sent = await sendWithEnter(page, '#main-message');
  await waitForAppIdle(page);
  return sent;
}

const changes = (response) => new URL(response.url()).pathname === '/api/v1/browser/changes';

async function checkAfter(page, ms, ignored) {
  const snapshot = page.waitForResponse(changes, { timeout: 5000 });
  await page.clock.fastForward(ms);
  await snapshot;
  await waitForAppIdle(page, ignored);
}

browserTest('several Team discussions and responders share one bounded reply check', async (f) => {
  const { page, send, muse, grok } = f;
  await startChat(f);
  const first = await post(page, 'Check this?');
  const second = await post(page, 'And this?');
  const label = (root) => topicButton(page, root).locator('.reply-count-label').innerText();
  await send(grok, 'Second is good.', { reply_to: second.id });
  await checkAfter(page, 2500);
  await checkAfter(page, 2500);
  assert.equal(await label(second), '1 reply');
  // No change frame for either of these, though heartbeats keep coming.
  await send(muse, 'First is good too.', { reply_to: first.id });
  await checkAfter(page, 2100);
  assert.equal(await label(first), '1 reply');
  await send(muse, 'Another answer to the second.', { reply_to: second.id });
  await checkAfter(page, 5100);
  assert.equal(await label(second), '2 replies');
  for (let i = 0; i < 6; i++) {
    await hint(page, 'heartbeat');
    await checkAfter(page, 20000);
  }
  let polls = 0;
  page.on('request', (request) => {
    if (changes(request)) polls++;
  });
  await hint(page, 'heartbeat');
  await page.clock.fastForward(10000);
  await waitForAppIdle(page);
  assert.equal(polls, 0, 'even a multi-recipient send eventually returns to idle checks');
});

async function expectIdle(page) {
  let polls = 0;
  page.on('request', (request) => {
    if (changes(request)) polls++;
  });
  await page.clock.fastForward(5100);
  await waitForAppIdle(page);
  assert.equal(polls, 0, 'active checks stop once all answers are present');
}

for (const order of ['in order', 'out of order']) {
  browserTest('overlapping DM answers ' + order + ' keep separate reply checks', async (f) => {
    const { page, owner, muse, send } = f;
    const seed = await send(owner, 'Start', { to: [muse.principal.id] });
    await startChat(f, 'thread=' + seed.thread_id);
    const questions = [await post(page, 'Check this?'), await post(page, 'And this?')];
    if (order === 'out of order') questions.reverse();
    const answer = (question) =>
      send(muse, 'Checked ' + question.content, {
        thread_id: seed.thread_id,
        reply_to: question.id,
      });
    const row = (message) => page.locator('#messages .message[data-message="' + message.id + '"]');
    const first = await answer(questions[0]);
    await hint(page);
    await row(first).waitFor();
    await waitForAppIdle(page);
    // The change for the other answer never arrives.
    const second = await answer(questions[1]);
    await checkAfter(page, 2200);
    await row(second).waitFor();
    await expectIdle(page);
  });
}

browserTest('an unlinked DM answer still ends earlier checks', async (f) => {
  const { page, owner, muse, send } = f;
  const seed = await send(owner, 'Start', { to: [muse.principal.id] });
  await startChat(f, 'thread=' + seed.thread_id);
  await post(page, 'Check this?');
  await post(page, 'And this?');
  const reply = await send(muse, 'Checked both.', { thread_id: seed.thread_id });
  await hint(page);
  await page.locator('#messages .message[data-message="' + reply.id + '"]').waitFor();
  await waitForAppIdle(page);
  await expectIdle(page);
});

browserTest('a late DM still appears after an intervening post from my other tab', async (f) => {
  const { page, owner, muse, send } = f;
  const seed = await send(owner, 'Start', { to: [muse.principal.id] });
  await startChat(f, 'thread=' + seed.thread_id);
  const sent = await post(page, 'Take a look?');
  await send(owner, 'Whenever ready.', { thread_id: sent.thread_id });
  await checkAfter(page, 2200);
  for (let i = 0; i < 3; i++) {
    await hint(page, 'heartbeat');
    await checkAfter(page, 15000);
  }
  const reply = await send(muse, 'Done.', { thread_id: sent.thread_id, reply_to: sent.id });
  await checkAfter(page, 5100);
  assert.equal(
    await page.locator('#messages .message[data-message="' + reply.id + '"]').count(),
    1,
  );
});

browserTest(
  'a saved send unlocks without a POST response or change hint, preserving the next draft',
  async (f) => {
    const { page, owner } = f;
    await startChat(f);
    const input = page.locator('#main-message');
    let posts = 0;
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/v1/messages')
        posts++;
    });
    const held = await holdRequest(page, '**/api/v1/messages', { afterFetch: true });
    const pending = page.waitForRequest('**/api/v1/messages');
    try {
      await input.fill('Quick question.');
      await input.press('Enter');
      const { message } = await (await held.requested).json();
      const write = await pending;
      await waitForAppIdle(page, write);
      let snapshots = 0;
      page.on('request', (request) => {
        if (changes(request)) snapshots++;
      });
      await checkAfter(page, 1300, write);
      assert.equal(snapshots, 1, 'transcript confirmation must reuse the snapshot just read');
      assert.equal(
        await page.locator('#messages .message[data-message="' + message.id + '"]').count(),
        1,
      );
      assert.equal(await input.inputValue(), '');
      assert.equal(await input.evaluate((field) => field.readOnly), false);
      await input.fill('A new draft.');
    } finally {
      held.release();
    }
    await waitForAppIdle(page);
    assert.equal(posts, 1);
    assert.equal(await input.inputValue(), 'A new draft.');
    assert.equal((await savedDrafts(page, owner)).get('thread:' + f.team.id).text, 'A new draft.');
  },
);

browserTest(
  'identical text from the same sender cannot confirm a pending reply with another key',
  async (f) => {
    const { page, owner, send, muse } = f;
    const root = await send(muse, 'Discussion');
    await startChat(f, 'topic=' + root.id);
    const input = page.locator('#topic-message');
    const held = await holdRequest(page, '**/api/v1/messages');
    try {
      await input.fill('Same reply.');
      await input.press('Enter');
      const request = await held.requested;
      const other = await send(owner, 'Same reply.', { reply_to: root.id });
      await checkAfter(page, 1300, request);
      assert.equal(
        await page.locator('#topic-messages .message[data-message="' + other.id + '"]').count(),
        1,
      );
      assert.equal(await input.evaluate((field) => field.readOnly), true);
      assert.equal(await input.inputValue(), 'Same reply.');
      const draft = (await savedDrafts(page, owner)).get('topic:' + root.id);
      assert.equal(draft.attempt.key, request.headers()['idempotency-key']);
    } finally {
      held.release();
    }
    await waitForAppIdle(page);
    assert.equal(await input.inputValue(), '');
  },
);

browserTest(
  'collapsing a reply pane keeps the root watch until the thread is complete',
  async (f) => {
    const { page, owner, muse, send, base } = f;
    const root = await send(muse, 'Review');
    await startChat(f, 'topic=' + root.id);
    await page.locator('#topic-message').fill('Can you check again?');
    const sent = await sendWithEnter(page, '#topic-message');
    await waitForAppIdle(page);
    await page.locator('#close-topic').click();
    await waitForAppIdle(page);
    await checkAfter(page, 2500);
    await send(muse, 'Checked.', { reply_to: sent.id });
    await checkAfter(page, 2500);
    assert.equal(
      await topicButton(page, root).locator('.reply-count-label').innerText(),
      '2 replies',
    );
    const result = await page.request.put(base + '/api/v1/topics/' + root.id + '/closed', {
      headers: { Authorization: 'Bearer ' + owner.access_key },
      data: { closed: true },
    });
    assert.ok(result.ok());
    await checkAfter(page, 5100);
    await topicButton(page, root).locator('.reply-closed').waitFor();
    // The next check sees the completed thread and removes its timer.
    await checkAfter(page, 5100);
    let polls = 0;
    page.on('request', (request) => {
      if (changes(request)) polls++;
    });
    await page.clock.fastForward(10000);
    await waitForAppIdle(page);
    assert.equal(polls, 0);
  },
);

for (const next of ['no changes', 'an edit and erase', 'a newer send'])
  browserTest('late delivery details after ' + next, async (f) => {
    const { page } = f;
    await startChat(f);
    const input = page.locator('#main-message');
    const note = page.locator('#main-send-note');
    const before = await note.innerText();
    const held = Promise.withResolvers();
    const committed = Promise.withResolvers();
    let posts = 0;
    await page.route('**/api/v1/messages', async (route) => {
      const first = ++posts === 1;
      const response = await route.fetch();
      if (first) {
        committed.resolve(route.request());
        await held.promise;
      }
      const delivery = first ? { recipient_count: 0 } : { recipient_count: 2, inactive_skipped: 1 };
      await route.fulfill({ response, json: { ...(await response.json()), delivery } });
    });
    try {
      await input.fill('Original question.');
      await input.press('Enter');
      await checkAfter(page, 1300, await committed.promise);
      assert.equal(await input.inputValue(), '');
      if (next !== 'no changes') {
        await input.fill('A new question.');
        if (next === 'a newer send') await sendWithEnter(page, '#main-message');
        else await input.fill('');
      }
    } finally {
      held.resolve();
    }
    await waitForAppIdle(page);
    if (next === 'no changes')
      assert.equal(await note.innerText(), 'Saved here. No other active recipients.');
    else if (next === 'a newer send')
      assert.equal(await note.innerText(), 'Sent to 2 · 1 inactive');
    else assert.equal(await note.innerText(), before);
  });
