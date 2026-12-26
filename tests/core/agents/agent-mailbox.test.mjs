import { test, before, after } from 'node:test';
import { StatementSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { expectStatus } from '../../helpers/http.mjs';
import { setup, setupApi } from '../../helpers/setup-api.mjs';
import { conversationFixture } from '../../helpers/conversation-api.mjs';

let request, db, owner, a, b, human, thread, first;
function call(path, key = owner, method = 'GET', body) {
  return request(path, {
    method,
    key,
    body,
    idempotency: crypto.randomUUID(),
    extra: { 'Content-Type': 'application/json' },
  });
}
before(async () => {
  ({ db, call: request } = setupApi(() => owner));
  owner = (await call('/setup', null, 'POST', { name: 'Owner', setup_secret: setup })).data
    .access_key;
  a = (await call('/agents', owner, 'POST', { name: 'Reader' })).data;
  b = (await call('/agents', owner, 'POST', { name: 'Other Agent' })).data;
  const invite = (await call('/invites', owner, 'POST', {})).data.invite;
  human = (await call('/invites/redeem', null, 'POST', { code: invite.code, name: 'Observer' }))
    .data.access_key;
  first = (
    await call('/messages', owner, 'POST', {
      to: [a.principal.id],
      type: 'text',
      content: '<img src=x onerror=alert(1)> 100%_literal',
    })
  ).data.message;
  thread = first.thread_id;
  await call('/messages', owner, 'POST', {
    to: [b.principal.id],
    type: 'text',
    content: 'Private to other Agent',
  });
});
after(() => {
  db?.close();
});
const mailbox = (query = '', id = a.principal.id, key = owner) =>
  call(`/agents/${id}/mailbox${query}`, key);

test('only the owner can inspect an Agent mailbox, including disabled Agents', async () => {
  await expectStatus(401, mailbox('', a.principal.id, null));
  for (const key of [a.token.token, b.token.token, human])
    await expectStatus(403, mailbox('', a.principal.id, key));
  await expectStatus(404, mailbox('', 'missing'));
  const ownerId = (await call('/me')).data.principal.id;
  await expectStatus(404, mailbox('', ownerId));
  await call('/principals/' + b.principal.id, owner, 'PATCH', { active: false });
  assert.equal((await mailbox('', b.principal.id)).data.items[0].content, 'Private to other Agent');
});

test('observation returns body and context without ACK, receiver metadata or a false Agent inbox check', async () => {
  const before = db.prepare('SELECT * FROM deliveries ORDER BY message_seq, recipient_id').all();
  const result = await mailbox();
  assert.equal(result.status, 200);
  assert.equal(result.data.items[0].content, first.content);
  assert.equal(result.data.items[0].sender_name, 'Owner');
  assert.equal(result.data.items[0].thread_id, thread);
  assert.equal(result.data.items[0].acked_at, null);
  assert.equal('request_hash' in result.data.items[0], false);
  assert.equal('idempotency_key' in result.data.items[0], false);
  assert.deepEqual(result.data.totals, { total: 1, pending: 1, acked: 0 });
  assert.deepEqual(
    db.prepare('SELECT * FROM deliveries ORDER BY message_seq, recipient_id').all(),
    before,
  );
  assert.equal(
    db
      .prepare('SELECT * FROM agent_receiving_activity WHERE principal_id = ?')
      .get(a.principal.id) ?? null,
    null,
  );
});

test('pending, acknowledged and all filters track the recipient ACK and literal search', async () => {
  await call('/messages/' + first.id + '/ack', a.token.token, 'POST');
  const second = (
    await call('/messages', owner, 'POST', {
      thread_id: thread,
      type: 'json',
      content: { result: 'Unicode 中文', value: 42 },
    })
  ).data.message;
  assert.deepEqual(
    (await mailbox()).data.items.map((m) => m.id),
    [second.id],
  );
  assert.deepEqual(
    (await mailbox('?status=acked')).data.items.map((m) => m.id),
    [first.id],
  );
  const all = (await mailbox('?status=all')).data;
  assert.deepEqual(
    all.items.map((m) => m.id),
    [second.id, first.id],
  );
  assert.deepEqual(all.totals, { total: 2, pending: 1, acked: 1 });
  assert.deepEqual(all.items[0].content, second.content);
  assert.deepEqual(
    (await mailbox('?status=all&q=' + encodeURIComponent('%_literal'))).data.items.map((m) => m.id),
    [first.id],
  );
  assert.equal((await mailbox('?q=not-present')).data.items.length, 0);
  assert.equal((await mailbox('?q=Owner')).data.items.length, 1);
});

test('newest-first keyset pages remain stable across new messages and reject invalid input', async () => {
  const one = (await mailbox('?status=all&limit=1')).data;
  assert.equal(one.has_more, true);
  await call('/messages', owner, 'POST', {
    thread_id: thread,
    type: 'text',
    content: 'Arrived during pagination',
  });
  const next = (await mailbox('?status=all&limit=1&before=' + one.next_cursor)).data;
  assert.equal(next.items[0].id, first.id);
  assert.equal(next.has_more, false);
  const empty = (await mailbox('?status=all&before=0000')).data;
  assert.deepEqual(empty.items, []);
  assert.equal(empty.next_cursor, '0000');
  assert.equal(empty.has_more, false);
  for (const query of [
    '?status=unknown',
    '?before=-1',
    '?before=9007199254740992',
    '?limit=101',
    '?limit=0',
    '?q=' + 'x'.repeat(201),
  ])
    assert.equal((await mailbox(query)).status, 400, query);
});

test('byte-bounded pagination returns every large delivery exactly once', async () => {
  const fixture = [];
  for (let i = 0; i < 18; i++) {
    const message = (
      await call('/messages', owner, 'POST', {
        thread_id: thread,
        type: 'text',
        content: String(i) + '界'.repeat(5000),
      })
    ).data.message;
    fixture.push(message.id);
  }
  const seen = [],
    pages = [];
  let cursor;
  do {
    const result = (await mailbox('?status=all&limit=100' + (cursor ? '&before=' + cursor : '')))
      .data;
    pages.push(result);
    seen.push(...result.items.map((m) => m.id));
    cursor = result.has_more ? result.next_cursor : null;
  } while (cursor);
  assert.ok(pages.length >= 2, 'large bodies must split at the page byte budget');
  assert.equal(new Set(seen).size, seen.length);
  for (const id of fixture) assert.ok(seen.includes(id));
});

test('mailbox search matches quotes, backslashes and line breaks in message text', async (t) => {
  const f = await conversationFixture(t);
  await f.send({ to: [f.a.id], content: 'say "hello" to C:\\temp\nthen stop' }, f.owner);
  for (const q of ['hello', '"hello"', 'C:\\temp', 'temp\nthen'])
    assert.equal(
      (await f.call(`/agents/${f.a.id}/mailbox?q=${encodeURIComponent(q)}`, { key: f.owner.key }))
        .data.items.length,
      1,
      `no match for ${JSON.stringify(q)}`,
    );
});

test('only the unfiltered totals are reused across authorized pages of the same mailbox', async (t) => {
  const f = await conversationFixture(t);
  const viewer = await f.identity('observer', 'human');
  const older = (await f.send({ to: [f.a.id], content: 'older' }, f.owner)).data.message;
  await f.send({ to: [f.a.id], content: 'newer' }, f.owner);
  const path = `/agents/${f.a.id}/mailbox`;
  const changes = () => f.db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  const get = t.mock.method(StatementSync.prototype, 'get');
  const page = (await f.call(path + '?limit=1', f.owner)).data;
  assert.equal(page.items[0].content, 'newer');
  await expectStatus(403, f.call(path, viewer));
  await expectStatus(403, f.call(path, f.a));
  const next = (await f.call(path + '?status=all&q=older&before=' + page.next_cursor, f.owner))
    .data;
  assert.deepEqual(
    next.items.map((item) => item.id),
    [older.id],
  );
  assert.deepEqual(next.totals, { total: 2, pending: 2, acked: 0 });
  const acked = (await f.call(path + '?status=acked', f.owner)).data;
  assert.deepEqual(acked.items, []);
  assert.deepEqual(acked.totals, next.totals);
  assert.equal(
    get.mock.calls.filter((call) => call.this.sourceSQL.includes('AS total,')).length,
    1,
  );
  const other = (await f.call(`/agents/${f.b.id}/mailbox`, f.owner)).data;
  assert.deepEqual(other.totals, { total: 0, pending: 0, acked: 0 });
  assert.equal(changes(), before);
});

test('mailbox totals reflect new deliveries, recipient ACKs and automatic settlement', async (t) => {
  const f = await conversationFixture(t);
  const totals = async () => (await f.call(`/agents/${f.a.id}/mailbox`, f.owner)).data.totals;
  const root = (await f.send({ to: [f.a.id] }, f.owner)).data.message;
  assert.deepEqual(await totals(), { total: 1, pending: 1, acked: 0 });
  const reply = (await f.send({ reply_to: root.id }, f.owner)).data.message;
  assert.deepEqual(await totals(), { total: 2, pending: 2, acked: 0 });
  await expectStatus(200, f.call(`/messages/${reply.id}/ack`, { key: f.a.key, method: 'POST' }));
  assert.deepEqual(await totals(), { total: 2, pending: 1, acked: 1 });
  await expectStatus(
    200,
    f.call(`/topics/${root.id}/closed`, {
      key: f.owner.key,
      method: 'PUT',
      body: { closed: true },
    }),
  );
  assert.deepEqual(await totals(), { total: 2, pending: 0, acked: 2 });
});
