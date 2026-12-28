import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expectStatus } from '../../helpers/http.mjs';
import { conversationFixture } from '../../helpers/conversation-api.mjs';

test('mentions target only named members and keep group history and retries intact', async (t) => {
  const { call, send, createMessage, expectCall, owner, a, b, c } = await conversationFixture(t);
  const {
    data: { thread },
  } = await call('/threads', {
    key: owner.key,
    body: { title: 'Travel', members: [a.id, b.id] },
  });
  const post = (mentions, idempotencyKey) =>
    send(
      { thread_id: thread.id, content: 'Compare flights', mentions },
      { key: owner.key, idempotencyKey },
    );
  for (const invalid of [null, 'Muse', [c.id], [owner.id]]) await expectStatus(400, post(invalid));
  assert.deepEqual((await call('/threads/' + thread.id)).data.items, []);

  const key = 'compare-flights';
  const first = await post([a.id, a.id], key);
  assert.equal(first.status, 201);
  const { message } = first.data;
  assert.deepEqual(message.mentions, [a.id]);
  assert.equal((await post([a.id, a.id], key)).data.message.id, message.id);
  await expectStatus(409, post([b.id], key));

  const broadcast = await createMessage({ thread_id: thread.id, mentions: [] }, owner);
  assert.equal(broadcast.mentions, undefined);
  const inboxIds = async (agent) => (await call('/inbox', agent)).data.items.map((row) => row.id);
  assert.deepEqual(await inboxIds(a), [message.id, broadcast.id]);
  assert.deepEqual(await inboxIds(b), [broadcast.id]);
  for (const [path, viewer] of [
    ['/threads/' + thread.id, b],
    ['/export', owner],
  ]) {
    const { items } = (await call(path, viewer)).data;
    assert.deepEqual(items.find((row) => row.id === message.id).mentions, [a.id]);
  }

  await expectCall(200, '/principals/' + a.id, {
    key: owner.key,
    method: 'PATCH',
    body: { active: false },
  });
  await expectStatus(200, post([a.id, a.id], key));
  await expectStatus(400, post([a.id]));
});
