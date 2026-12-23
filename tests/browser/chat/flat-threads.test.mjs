import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture as fixture } from '../../helpers/native-browser.mjs';

async function sendEnter(page, prefix = 'topic') {
  const received = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/v1/messages' &&
      response.request().method() === 'POST',
  );
  await page.locator('#' + prefix + '-message').press('Enter');
  const response = await received;
  assert.ok(response.ok());
  const result = await response.json();
  await page.waitForFunction(
    (prefix) => document.querySelector('#' + prefix + '-message').value === '',
    prefix,
  );
  return result;
}
async function savedDraft(page, identity, key) {
  return page.evaluate(
    ({ identity, key }) =>
      new Map(JSON.parse(sessionStorage.getItem('openrelay-drafts:' + identity))).get(key),
    { identity, key },
  );
}

test(
  'Team threads keep legacy nested history flat and new replies attached to the root',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, owner, muse, grok, team } = f;
    const root = await f.send(muse.token.token, 'Original discussion', { thread_id: team.id });
    const first = await f.send(grok.token.token, 'First response', {
      thread_id: root.thread_id,
      reply_to: root.id,
    });
    const nested = await f.send(muse.token.token, 'Legacy reply to the response', {
      thread_id: root.thread_id,
      reply_to: first.id,
    });
    const originalRows = f.app.database
      .prepare('SELECT id,content,reply_to,topic_root_id FROM messages ORDER BY seq')
      .all();
    await f.start('thread=' + root.thread_id + '&topic=' + root.id);
    await page.locator(`#topic-messages [data-message="${nested.id}"]`).waitFor();
    assert.deepEqual(
      await page
        .locator('#topic-messages .message')
        .evaluateAll((messages) => messages.map((message) => message.dataset.message)),
      [first.id, nested.id],
    );
    assert.equal(
      await page.locator('.reply-quote,[data-action="reply"],.replying-label').count(),
      0,
    );
    const targets = [grok.principal.id],
      draftKey = 'topic:' + root.id;
    await page.evaluate(
      ({ identity, root, nested, targets }) => {
        sessionStorage.setItem(
          'openrelay-drafts:' + identity,
          JSON.stringify([
            [
              'topic:' + root.id,
              {
                text: 'Keep this draft and its recipients',
                targets,
                replyTo: nested.id,
                replyName: 'Muse',
                replySenderId: nested.sender_id,
                attempt: null,
              },
            ],
            [
              'thread:' + root.thread_id,
              {
                text: 'A new top-level message',
                targets: ['all'],
                replyTo: nested.id,
                attempt: null,
              },
            ],
          ]),
        );
      },
      { identity: owner.principal.id, root, nested, targets },
    );
    await page.reload();
    await page.locator(`#topic-root [data-message="${root.id}"]`).waitFor();
    assert.equal(
      await page.locator('#topic-message').inputValue(),
      'Keep this draft and its recipients',
    );
    const migrated = await savedDraft(page, owner.principal.id, draftKey);
    assert.deepEqual(migrated.targets, targets);
    for (const field of ['replyTo', 'replyName', 'replySenderId'])
      assert.equal(field in migrated, false);
    assert.equal(await page.locator('#topic-attention-label').innerText(), 'Notify: Grok Bot');
    const sent = (await sendEnter(page)).message;
    assert.equal(sent.reply_to, root.id);
    assert.equal(sent.topic_root_id, root.id);
    const recipients = f.app.database
      .prepare('SELECT recipient_id FROM deliveries WHERE message_seq=? ORDER BY recipient_id')
      .all(sent.seq)
      .map((row) => row.recipient_id);
    assert.deepEqual(recipients, [grok.principal.id]);
    assert.equal(await page.locator('#topic-attention-label').innerText(), 'Notify: Everyone');
    await page.locator('#topic-message').fill('A follow-up to everyone');
    const everyone = (await sendEnter(page)).message;
    assert.equal(everyone.reply_to, root.id);
    const delivered = f.app.database
      .prepare('SELECT recipient_id FROM deliveries WHERE message_seq=? ORDER BY recipient_id')
      .all(everyone.seq)
      .map((row) => row.recipient_id);
    assert.deepEqual(
      delivered,
      team.members
        .filter((person) => person.id !== owner.principal.id)
        .map((person) => person.id)
        .sort(),
    );
    await page.locator('#close-topic').click();
    assert.equal(await page.locator('#main-message').inputValue(), 'A new top-level message');
    const topLevel = (await sendEnter(page, 'main')).message;
    assert.equal(topLevel.reply_to, undefined);
    assert.equal(topLevel.topic_root_id, undefined);
    const retained = f.app.database
      .prepare('SELECT id,content,reply_to,topic_root_id FROM messages WHERE seq<=? ORDER BY seq')
      .all(nested.seq);
    assert.deepEqual(
      retained,
      originalRows,
      'flattening is presentation only; agent history remains intact',
    );
    assert.equal((await f.status(root)).readers.length, 0);
  },
);

test(
  'an uncertain legacy nested send retries its exact payload, then new replies use the root',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, owner, muse, grok, team } = f;
    const root = await f.send(muse.token.token, 'Retry context', { thread_id: team.id });
    const parent = await f.send(grok.token.token, 'Legacy reply target', {
      thread_id: team.id,
      reply_to: root.id,
    });
    const data = {
      thread_id: team.id,
      type: 'text',
      content: 'Already committed, response was lost',
      reply_to: parent.id,
      mentions: [grok.principal.id],
    };
    const key = 'flat-thread-legacy-uncertain';
    const initial = await fetch(f.base + '/api/v1/messages', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + owner.access_key,
        'Content-Type': 'application/json',
        'Idempotency-Key': key,
      },
      body: JSON.stringify(data),
    });
    assert.equal(initial.status, 201);
    const committed = (await initial.json()).message;
    await f.start('thread=' + team.id + '&topic=' + root.id);
    const draftKey = 'topic:' + root.id,
      attempt = { key, data };
    await page.evaluate(
      ({ identity, draftKey, parent, attempt }) => {
        sessionStorage.setItem(
          'openrelay-drafts:' + identity,
          JSON.stringify([
            [
              draftKey,
              {
                text: attempt.data.content,
                targets: attempt.data.mentions,
                replyTo: parent.id,
                replyName: 'Grok Bot',
                replySenderId: parent.sender_id,
                attempt,
              },
            ],
          ]),
        );
      },
      { identity: owner.principal.id, draftKey, parent, attempt },
    );
    await page.reload();
    await page.locator(`#topic-root [data-message="${root.id}"]`).waitFor();
    assert.equal(await page.locator('#topic-send').innerText(), 'Retry send');
    assert.equal(await page.locator('#topic-message').getAttribute('readonly'), '');
    assert.deepEqual((await savedDraft(page, owner.principal.id, draftKey)).attempt, attempt);
    assert.equal(
      await page.locator('.replying-label,.reply-quote,[data-action="reply"]').count(),
      0,
    );
    const request = page.waitForRequest(
      (request) =>
        new URL(request.url()).pathname === '/api/v1/messages' && request.method() === 'POST',
    );
    const replayed = await sendEnter(page),
      retry = await request;
    assert.deepEqual(retry.postDataJSON(), data);
    assert.equal(retry.headers()['idempotency-key'], key);
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.message.id, committed.id);
    assert.equal(
      f.app.database.prepare('SELECT COUNT(*) AS count FROM messages WHERE id=?').get(committed.id)
        .count,
      1,
    );
    await page.locator('#topic-message').fill('Now a fresh thread reply');
    const fresh = (await sendEnter(page)).message;
    assert.equal(fresh.reply_to, root.id);
    assert.equal(fresh.topic_root_id, root.id);
    assert.equal(
      f.app.database.prepare('SELECT reply_to FROM messages WHERE id=?').get(committed.id).reply_to,
      parent.id,
    );
  },
);
