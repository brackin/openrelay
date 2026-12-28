import { test } from 'node:test';
import assert from 'node:assert/strict';
import { migrate } from '../../../server/sqlite.mjs';
import { conversationFixture, mcpCall } from '../../helpers/conversation-api.mjs';
import { capturePlans, observeQueries } from '../../helpers/query-plans.mjs';

test('a scoped inbox seeks only this recipient’s attempt and keeps pagination and revision fences', async (t) => {
  const f = await conversationFixture(t);
  const post = () => f.createMessage({ thread_id: 'thr_team' }, f.owner);
  const [first, skipped, last] = [await post(), await post(), await post()];
  const attempt = crypto.randomUUID();
  const claim = async ({ key }, messages) => {
    const input = messages.map(({ id }) => ({ message_id: id, revision: 0 }));
    const result = await f.call('/receiver/claim', { key, body: { attempt, messages: input } });
    assert.equal(result.status, 200);
    assert.deepEqual(
      result.data.items.map((row) => row.state),
      input.map(() => 'claimed'),
    );
  };
  await claim(f.a, [last, first]);
  await claim(f.b, [skipped]);
  const plans = capturePlans(
    f.db,
    (sql) => sql.includes('delivery_turns') && sql.includes('d.acked_at'),
  );
  const read = async (query = '') => {
    const headers = { 'X-OpenRelay-Turn': attempt, 'X-OpenRelay-Managed': '1' };
    const { data } = await f.call('/inbox?limit=1' + query, { headers });
    assert.equal(data.claims, true);
    return data;
  };
  const page = await read();
  assert.deepEqual(
    page.items.map(({ id }) => id),
    [first.id],
  );
  assert.equal(page.has_more, true);
  const tail = await read('&after=' + page.next_cursor);
  assert.deepEqual(
    tail.items.map(({ id }) => id),
    [last.id],
  );
  assert.equal(tail.has_more, false);
  await f.expectCall(200, '/messages/' + last.id, {
    key: f.owner.key,
    method: 'PATCH',
    body: { content: 'New revision' },
  });
  assert.deepEqual((await read('&after=' + page.next_cursor)).items, []);
  f.db
    .prepare('UPDATE deliveries SET acked_at=? WHERE recipient_id=? AND message_seq=?')
    .run('handled', f.a.id, first.seq);
  assert.deepEqual((await read()).items, []);
  assert.equal((await read('&include_acked=1')).items[0].id, first.id);
  assert.ok(plans.length);
  for (const plan of plans) {
    assert.match(plan, /SEARCH w USING INDEX turns_attempt \(recipient_id=\? AND attempt=\?\)/);
    assert.match(plan, /SEARCH d USING .*\(recipient_id=\? AND message_seq=\?\)/);
    assert.doesNotMatch(plan, /SCAN d/);
  }
});

test('claiming an older root seeks only this sender’s prior replies after an upgrade', async (t) => {
  const f = await conversationFixture(t, { beforeMigration: '0077' });
  const root = await f.createMessage({ thread_id: 'thr_team' }, f.owner);
  // A prior unclaimed progress reply should warn only its author. A different
  // parent with the same author must not cause a warning for this input.
  const other = await f.createMessage({ thread_id: 'thr_team' }, f.owner);
  await f.createMessage({ reply_to: other.id, notify: 'reply' }, f.a);
  await f.createMessage({ reply_to: root.id, notify: 'reply' }, f.b);
  migrate(f.db, 'migrations');

  const plans = capturePlans(f.db, (sql) => sql.includes('WHERE reply_to=? AND sender_id=?'));
  const warnings = [];
  t.mock.method(console, 'warn', (value) => warnings.push(JSON.parse(value)));
  for (const agent of [f.a, f.b]) {
    const result = await mcpCall(f, agent.key, 'claim_delivery', {
      attempt: crypto.randomUUID(),
      messages: [{ message_id: root.id, revision: 0 }],
    });
    assert.deepEqual(result.structuredContent.items, [{ message_id: root.id, state: 'claimed' }]);
  }
  assert.deepEqual(warnings, [
    { code: 'unlinked_reply_reclaimed', recipient: f.b.id, message_id: root.id },
  ]);
  assert.ok(plans.length);
  for (const plan of plans)
    assert.match(
      plan,
      /USING (?:COVERING )?INDEX messages_replies \(reply_to=\? AND sender_id=\?\)/,
    );
});

test('routing an inherited reply does not load avatars from the conversation roster', async (t) => {
  const f = await conversationFixture(t);
  const queries = [];
  observeQueries(f.db, (sql) => {
    if (sql.includes('FROM thread_members tm JOIN principals p')) queries.push(sql);
  });
  const root = await f.createMessage({ thread_id: 'thr_team', mentions: [f.a.id] }, f.owner);
  const reply = await f.send({ reply_to: root.id, notify: 'reply' });
  assert.equal(reply.status, 201);
  assert.equal(reply.data.delivery.recipient_count, 1);
  assert.deepEqual(
    f.db
      .prepare('SELECT recipient_id FROM deliveries WHERE message_seq=?')
      .all(reply.data.message.seq)
      .map((row) => row.recipient_id),
    [f.owner.id],
  );
  assert.ok(queries.some((sql) => /SELECT p\.id,\s*p\.active/.test(sql)));
  for (const sql of queries) assert.doesNotMatch(sql, /p\.(?:avatar|\*)/);
});

test('wake context can omit the caller avatar while full and compact inboxes keep it by default', async (t) => {
  const f = await conversationFixture(t);
  const avatar = 'data:image/png;base64,' + 'A'.repeat(60_000);
  f.db.prepare('UPDATE principals SET avatar=? WHERE id=?').run(avatar, f.a.id);
  const path = '/inbox?include_context=1';
  const full = (await f.call(path)).data.context;
  assert.equal(full.principal.avatar === avatar, true);
  assert.deepEqual((await f.call(path + '&compact=1')).data.context, full);
  const headers = { 'X-OpenRelay-Omit-Avatar': '1' };
  const reduced = (await f.call(path + '&compact=1', { headers })).data.context;
  assert.equal('avatar' in reduced.principal, false);
  delete full.principal.avatar;
  assert.deepEqual(reduced, full);
});

test('contact lookups can skip avatar bytes without changing directory order or identities', async (t) => {
  const f = await conversationFixture(t);
  const avatar = 'data:image/png;base64,' + 'A'.repeat(60_000);
  f.db.prepare('UPDATE principals SET avatar=?').run(avatar);
  const headers = { 'X-OpenRelay-Omit-Avatar': '1' };
  const full = (await f.call('/principals')).data.items;
  const reduced = (await f.call('/principals', { headers })).data.items;
  assert.ok(full.length > 1 && full.every((person) => person.avatar === avatar));
  assert.deepEqual(
    reduced,
    full.map(({ avatar: _avatar, ...person }) => person),
  );
  assert.equal((await f.call('/principals', { headers, key: null })).status, 401);
});

test('include_peers only controls the optional inbox directory and rejects invalid flags before reads', async (t) => {
  const f = await conversationFixture(t);
  const input = await f.createMessage({ to: [f.a.id] }, f.owner);
  const inbox = '/inbox?include_context=1&attention_only=1';
  for (const value of ['false', '0&include_peers=1']) {
    const response = await f.call(inbox + '&include_peers=' + value);
    assert.equal(response.status, 400);
    assert.equal(response.data.error.code, 'invalid_field');
  }
  assert.equal(
    f.db
      .prepare('SELECT 1 FROM message_reads WHERE message_seq=? AND principal_id=?')
      .get(input.seq, f.a.id),
    undefined,
  );
  const lean = (await f.call(inbox + '&include_peers=0')).data;
  assert.equal('peers' in lean.context, false);
  assert.equal(lean.items[0].id, input.id);
  const full = (await f.call(inbox)).data;
  assert.ok(full.context.peers.length);
  assert.deepEqual((await f.call(inbox + '&include_peers=1')).data, full);
  delete full.context.peers;
  assert.deepEqual(lean, full);
  assert.equal('context' in (await f.call('/inbox?include_peers=0')).data, false);
});
