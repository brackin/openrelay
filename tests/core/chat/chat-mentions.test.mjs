import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, setupApi } from '../../helpers/setup-api.mjs';

let request, db, owner, a, b, outsider, thread;
function call(path, key = owner, body, { method = body ? 'POST' : 'GET', headers } = {}) {
  return request(path, {
    method,
    key,
    body,
    idempotency: crypto.randomUUID(),
    extra: { 'Content-Type': 'application/json', ...headers },
  });
}
before(async () => {
  ({ db, call: request } = setupApi(() => owner));
  owner = (await call('/setup', null, { name: 'Owner', setup_secret: setup })).data.access_key;
  a = (await call('/agents', owner, { name: 'Grok Bot' })).data;
  b = (await call('/agents', owner, { name: 'Muse' })).data;
  outsider = (await call('/agents', owner, { name: 'Not a member' })).data;
  thread = (
    await call('/threads', owner, { title: 'Travel', members: [a.principal.id, b.principal.id] })
  ).data.thread;
});
after(() => db?.close());
test('mentions notify named members while every member retains the group history', async () => {
  const result = await call('/messages', owner, {
    thread_id: thread.id,
    type: 'text',
    content: '@Muse compare refundable flights.',
    mentions: [b.principal.id, b.principal.id],
  });
  assert.equal(result.status, 201);
  assert.deepEqual(result.data.message.mentions, [b.principal.id]);
  assert.ok(
    (await call('/inbox', b.token.token)).data.items.some((m) => m.id === result.data.message.id),
  );
  assert.ok(
    !(await call('/inbox', a.token.token)).data.items.some((m) => m.id === result.data.message.id),
  );
  const history = (await call('/threads/' + thread.id, a.token.token)).data.items;
  assert.deepEqual(history.find((m) => m.id === result.data.message.id).mentions, [b.principal.id]);
  const overview = (await call('/overview')).data.items.find(
    (m) => m.id === result.data.message.id,
  );
  assert.deepEqual(overview.mentions, [b.principal.id]);
  assert.deepEqual(
    (await call('/export')).data.items.find((m) => m.id === result.data.message.id).mentions,
    [b.principal.id],
  );
});
test('mentions validate membership, active state, type and idempotency without changing legacy broadcasts', async () => {
  const baseline = (await call('/threads/' + thread.id)).data.items.length;
  for (const mentions of [
    null,
    'Muse',
    [outsider.principal.id],
    [(await call('/me')).data.principal.id],
  ])
    assert.equal(
      (
        await call('/messages', owner, {
          thread_id: thread.id,
          type: 'text',
          content: 'invalid',
          mentions,
        })
      ).status,
      400,
    );
  assert.equal((await call('/threads/' + thread.id)).data.items.length, baseline);
  const payload = {
      thread_id: thread.id,
      type: 'text',
      content: 'Choose a flight.',
      mentions: [b.principal.id],
    },
    headers = { 'Idempotency-Key': crypto.randomUUID() };
  const first = await call('/messages', owner, payload, { headers });
  assert.equal(
    (await call('/messages', owner, payload, { headers })).data.message.id,
    first.data.message.id,
  );
  assert.equal(
    (await call('/messages', owner, { ...payload, mentions: [a.principal.id] }, { headers }))
      .status,
    409,
  );
  const broadcast = (
    await call('/messages', owner, {
      thread_id: thread.id,
      type: 'text',
      content: 'A normal group message.',
      mentions: [],
    })
  ).data.message;
  for (const agent of [a, b])
    assert.ok(
      (await call('/inbox', agent.token.token)).data.items.some((m) => m.id === broadcast.id),
    );
  assert.equal(broadcast.mentions, undefined);
  await call('/principals/' + b.principal.id, owner, { active: false }, { method: 'PATCH' });
  assert.equal(
    (await call('/messages', owner, payload, { headers })).status,
    200,
    'an identical committed retry survives recipient retirement',
  );
  assert.equal((await call('/messages', owner, payload)).status, 400);
});
