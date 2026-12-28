import { test } from 'node:test';
import assert from 'node:assert/strict';
import { migrate } from '../../../server/sqlite.mjs';
import { NativeWakeDispatcher } from '../../../server/wake-dispatcher.mjs';
import { McpEventsService } from '../../../server/mcp-events.mjs';
import { conversationFixture } from '../../helpers/conversation-api.mjs';
import { capturePlans } from '../../helpers/query-plans.mjs';

async function presence(f, principal = f.a) {
  const result = await f.call('/agents/presence', { key: f.owner.key });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  return result.data.items.find((item) => item.id === principal.id);
}

test('presence requires a human identity and preserves enabled versus disabled agent state', async (t) => {
  const f = await conversationFixture(t),
    viewer = await f.identity('viewer', 'human');
  f.db.prepare('UPDATE principals SET active=0 WHERE id=?').run(f.c.id);
  for (const key of [null, 'invalid-key'])
    assert.equal((await f.call('/agents/presence', { key })).status, 401);
  const denied = await f.call('/agents/presence', { key: f.a.key });
  assert.equal(denied.status, 403);
  assert.equal(denied.data.error.code, 'human_required');
  for (const key of [f.owner.key, viewer.key]) {
    const result = await f.call('/agents/presence', { key });
    assert.equal(result.status, 200);
    assert.deepEqual(
      result.data.items.map((item) => item.id).sort(),
      [f.a.id, f.b.id, f.c.id].sort(),
    );
    assert.ok(result.data.items.every((item) => item.last_active_at === null));
    assert.equal(result.data.items.find((item) => item.id === f.a.id).active, 1);
    const disabled = result.data.items.find((item) => item.id === f.c.id);
    assert.equal(disabled.active, 0);
    assert.equal(disabled.notification.state, 'disabled');
    assert.ok(!('receiving' in disabled));
    if (key === viewer.key) assert.ok(result.data.items.every((item) => !('receiving' in item)));
  }
});

test('only the owner gets a compact receiving hint independent of recent activity', async (t) => {
  const f = await conversationFixture(t);
  const { db, env, a, b, c, owner } = f;
  const viewer = await f.identity('viewer', 'human');
  env.NATIVE_WAKE = new NativeWakeDispatcher(db);
  env.MCP_EVENTS = new McpEventsService(db, {
    fetcher: async (_, { body }) => Response.json({ challenge: JSON.parse(body).challenge }),
  });
  const url = 'https://receiver.example.com/inbox';
  await env.NATIVE_WAKE.configure(a.id, {
    provider: 'webhook',
    url,
    token: 'fixture-native-token',
  });
  await env.MCP_EVENTS.subscribe(
    { principalId: b.id, tokenId: 'tok_' + b.id, origin: 'https://mail.example.com' },
    {
      name: 'inbox.ready',
      arguments: {},
      delivery: { mode: 'webhook', url, secret: 'whsec_' + Buffer.alloc(32, 1).toString('base64') },
    },
  );
  const sent = await f.createMessage({ to: [owner.id] }, c);
  const plans = capturePlans(db, (sql) => sql.includes('AS last_ack_at'));
  const read = async (key) => {
    const data = (await f.call('/agents/presence', { key })).data;
    assert.doesNotMatch(
      JSON.stringify(data),
      /receiver\.example|fixture-native|pending_count|wake|whsec_/,
    );
    return new Map(data.items.map((row) => [row.id, row]));
  };
  const viewerRows = await read(viewer.key);
  for (const agent of viewerRows.values()) assert.ok(!('receiving' in agent));
  const rows = await read(owner.key);
  assert.equal(rows.get(a.id).receiving, 'configured');
  assert.equal(rows.get(b.id).receiving, 'configured');
  assert.equal(rows.get(a.id).last_active_at, null, 'a connected app may be quiet');
  assert.equal(rows.get(c.id).last_active_at, sent.created_at);
  assert.equal(rows.get(c.id).receiving, 'manual', 'a recent post proves nothing about wake-ups');
  assert.doesNotMatch(plans[0], /deliveries_pending_attention/);
  assert.match(plans[1], /SEARCH .*INDEX deliveries_pending_attention \(recipient_id=\?\)/);
  assert.equal(plans[1].match(/deliveries_pending_attention/g)?.length, 1);
  env.AGENT_EVENTS = { connectionCount: (id) => Number(id === c.id) };
  assert.equal((await presence(f, c)).receiving, 'configured');
  env.AGENT_EVENTS.connectionCount = () => 0;
  assert.equal((await presence(f, c)).receiving, 'manual');
  const addressed = await f.createMessage({ to: [a.id, b.id] }, owner);
  db.prepare("UPDATE messages SET created_at='2001-01-01T00:00:00Z' WHERE seq=?").run(
    addressed.seq,
  );
  const stalled = await read(owner.key);
  assert.equal(stalled.get(a.id).receiving, 'attention');
  assert.equal(stalled.get(b.id).receiving, 'attention');
  // After normal mail settles, only the native service can address this wide sequence.
  db.prepare("UPDATE deliveries SET acked_at='handled' WHERE message_seq=?").run(addressed.seq);
  db.exec(`INSERT INTO messages(seq,id,thread_id,sender_id,type,content,idempotency_key,request_hash,created_at)
    VALUES(9007199254740993,'wide','thr_team','owner','text','"Example"','wide','hash','2001-01-01T00:00:00Z')`);
  db.prepare(
    'INSERT INTO deliveries(recipient_id,message_seq,wake_requested) VALUES (?,9007199254740993,1),(?,9007199254740993,1)',
  ).run(a.id, b.id);
  const wide = await read(owner.key);
  assert.equal(wide.get(a.id).receiving, 'attention');
  assert.equal(wide.get(b.id).receiving, 'configured');
  assert.equal((await env.MCP_EVENTS.status(b.id)).pending_count, 0);
  db.prepare("UPDATE tokens SET revoked_at='2001-01-01T00:00:00Z' WHERE principal_id=?").run(a.id);
  assert.ok(!('receiving' in (await presence(f, a))), 'no valid access key');
});

test('missing or unavailable observations preserve activity without guessing a receiving method', async (t) => {
  const f = await conversationFixture(t);
  const posted = await f.createMessage({ thread_id: 'thr_team' });
  let individuallyRead = false;
  f.env.NATIVE_WAKE = {
    status() {
      individuallyRead = true;
    },
  };
  for (const statusPage of [
    undefined,
    () => new Map(),
    () => {
      throw new Error('unavailable');
    },
  ]) {
    f.env.NATIVE_WAKE.statusPage = statusPage;
    const item = await presence(f);
    assert.equal(item.last_active_at, posted.created_at);
    assert.ok(!('receiving' in item));
  }
  assert.equal(individuallyRead, false, 'presence never falls back to one request per agent');
});

test('inbox checks, fetched context and read receipts do not establish activity', async (t) => {
  const f = await conversationFixture(t);
  assert.deepEqual((await f.call('/inbox')).data.items, []);
  assert.equal((await f.call('/probe')).data.pending, false);
  let current = await presence(f);
  assert.ok(current.last_checked_at, 'checks remain visible as diagnostics');
  assert.equal(current.last_active_at, null);

  const sent = await f.send(
    { thread_id: 'thr_team', content: 'Context for Muse' },
    { key: f.b.key },
  );
  assert.equal(sent.status, 201);
  const message = sent.data.message;
  for (const path of [
    '/team?metadata_only=1',
    '/threads/thr_team?metadata_only=1',
    '/threads/thr_team/topics/status?message_ids=' + message.id,
    '/messages/' + message.id + '/receipts',
    '/messages/' + message.id,
    '/topics/' + message.id,
    '/inbox',
  ]) {
    assert.equal((await f.call(path)).status, 200, path);
    assert.equal((await presence(f)).last_active_at, null, path);
  }
  assert.equal(
    f.db.prepare('SELECT COUNT(*) AS n FROM message_reads WHERE principal_id=?').get(f.a.id).n,
    1,
  );
  assert.equal(
    f.db
      .prepare('SELECT acked_at FROM deliveries WHERE recipient_id=? AND message_seq=?')
      .get(f.a.id, message.seq).acked_at,
    null,
  );
  current = await presence(f);
  assert.equal(current.notification.state, 'unsupported');
  assert.equal(current.last_active_at, null);
});

test('sending, acknowledging and adding or removing reactions contribute their latest action time', async (t) => {
  const f = await conversationFixture(t);
  const incoming = await f.createMessage({ thread_id: 'thr_team' }, { key: f.b.key });
  assert.equal((await presence(f, f.b)).last_active_at, incoming.created_at);
  assert.equal((await presence(f)).last_active_at, null);
  assert.equal((await f.call('/messages/' + incoming.id + '/ack', { body: {} })).status, 200);
  const ack =
    f.db
      .prepare('SELECT acked_at FROM deliveries WHERE recipient_id=? AND message_seq=?')
      .get(f.a.id, incoming.seq) ?? null;
  assert.ok(ack.acked_at);
  assert.equal((await presence(f)).last_active_at, ack.acked_at);
  f.db
    .prepare('UPDATE deliveries SET acked_at=? WHERE recipient_id=? AND message_seq=?')
    .run('2000-01-01T00:00:00.000Z', f.a.id, incoming.seq);

  for (const [method, action] of [
    ['PUT', 'added'],
    ['DELETE', 'removed'],
  ]) {
    const result = await f.call('/messages/' + incoming.id + '/reactions', {
      method,
      body: { emoji: '👍' },
    });
    assert.equal(result.status, 200);
    const event =
      f.db
        .prepare(
          'SELECT action,created_at FROM reaction_events WHERE principal_id=? ORDER BY seq DESC LIMIT 1',
        )
        .get(f.a.id) ?? null;
    assert.equal(event.action, action);
    assert.equal((await presence(f)).last_active_at, event.created_at);
  }
  assert.equal(
    f.db.prepare('SELECT COUNT(*) AS n FROM message_reactions WHERE principal_id=?').get(f.a.id).n,
    0,
  );
  const latestReaction = (await presence(f)).last_active_at;
  const laterAck = new Date(Date.parse(latestReaction) + 1000).toISOString();
  f.db
    .prepare('UPDATE deliveries SET acked_at=? WHERE recipient_id=? AND message_seq=?')
    .run(laterAck, f.a.id, incoming.seq);
  assert.equal(
    (await presence(f)).last_active_at,
    laterAck,
    'choose the latest source, not a preferred action type',
  );
  const outgoing = await f.createMessage({ thread_id: 'thr_team', content: 'I handled it' });
  const laterSend = new Date(Date.parse(laterAck) + 1000).toISOString();
  f.db.prepare('UPDATE messages SET created_at=? WHERE id=?').run(laterSend, outgoing.id);
  assert.equal((await presence(f)).last_active_at, laterSend);
  f.db.prepare('UPDATE principals SET active=0 WHERE id=?').run(f.a.id);
  const disabled = await presence(f);
  assert.equal(disabled.active, 0);
  assert.equal(
    disabled.last_active_at,
    laterSend,
    'disabling an agent preserves its historical activity',
  );
});

test('reading presence does not alter identities, delivery state, receiver configuration or receipts', async (t) => {
  const f = await conversationFixture(t);
  await f.send({ thread_id: 'thr_team' });
  await f.call('/inbox', { key: f.b.key });
  await f.call('/channels', { key: f.owner.key });
  async function snapshot() {
    const tables = f.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all();
    const contents = {};
    for (const { name } of tables)
      contents[name] = f.db.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '"').all();
    return contents;
  }
  const before = await snapshot();
  await presence(f);
  await presence(f);
  assert.deepEqual(await snapshot(), before);
});

test('agents can share the same oldest pending message and acknowledge it independently', async (t) => {
  const f = await conversationFixture(t);
  const first = await f.send({ to: [f.a.id, f.b.id] }, { key: f.owner.key });
  assert.equal(first.status, 201);
  const read = async () => {
    const { data } = await f.call('/agents/receiving', { key: f.owner.key });
    return new Map(data.items.map((agent) => [agent.id, agent.oldest_pending?.id]));
  };
  const id = first.data.message.id;
  const before = await read();
  assert.equal(before.get(f.a.id), id);
  assert.equal(before.get(f.b.id), id);
  const ack = await f.call('/messages/' + id + '/ack', { method: 'POST', key: f.a.key });
  assert.equal(ack.status, 200);
  const after = await read();
  assert.equal(after.get(f.a.id), undefined);
  assert.equal(after.get(f.b.id), id);
});

test('upgrading preserves real ACKs behind newer settlements and leaves pending work intact', async (t) => {
  const { db, call, owner, a, b, c } = await conversationFixture(t, { beforeMigration: '0066' });
  db.exec(`
    INSERT INTO threads(id,title,created_by,message_count,last_message_seq)
      VALUES ('thr_team','Team','owner',4,4);
    INSERT INTO thread_members SELECT 'thr_team',id FROM principals;
    INSERT INTO messages(seq,id,thread_id,sender_id,type,content,idempotency_key,request_hash)
      SELECT column1,'m'||column1,'thr_team','owner','text','"Example"',column1,'hash'
      FROM (VALUES (1),(2),(3),(4));
  `);
  const delivery = db.prepare(
    'INSERT INTO deliveries(recipient_id,message_seq,acked_at,settled) VALUES (?,?,?,?)',
  );
  const earlier = '2024-08-01T09:00:00.000Z';
  const latest = '2024-08-01T10:00:00.000Z';
  delivery.run(a.id, 1, latest, 0);
  delivery.run(a.id, 2, earlier, 0);
  delivery.run(b.id, 1, earlier, 0);
  for (const agent of [a, b, c]) delivery.run(agent.id, 3, '2024-08-01T11:00:00.000Z', 1);
  delivery.run(a.id, 4, null, 0);
  db.prepare('UPDATE principals SET active=0 WHERE id=?').run(b.id);
  const rows = () => db.prepare('SELECT * FROM deliveries ORDER BY rowid').all();
  const before = rows();
  migrate(db, 'migrations');
  migrate(db, 'migrations');
  assert.deepEqual(rows(), before);
  const read = async (path) => {
    const { status, data } = await call(path, { key: owner.key });
    assert.equal(status, 200);
    return new Map(data.items.map((item) => [item.id, item]));
  };
  const activity = await read('/agents/presence');
  const receiving = await read('/agents/receiving');
  for (const [agent, ack] of [
    [a, latest],
    [b, earlier],
    [c, null],
  ]) {
    assert.equal(activity.get(agent.id).last_active_at, ack);
    assert.equal(receiving.get(agent.id).last_ack_at, ack);
    assert.equal(receiving.get(agent.id).pending_count, agent === a ? 1 : 0);
  }
  assert.equal(activity.get(b.id).active, 0);
  assert.equal(receiving.get(b.id).connection_state, 'disabled');
  assert.equal(receiving.get(a.id).oldest_pending.id, 'm4');
  const ack = await call('/messages/m4/ack', { key: a.key, body: {} });
  assert.equal(ack.status, 200);
  assert.equal((await read('/agents/presence')).get(a.id).last_active_at, ack.data.acked_at);
  const after = (await read('/agents/receiving')).get(a.id);
  assert.equal(after.last_ack_at, ack.data.acked_at);
  assert.equal(after.oldest_pending, null);
  assert.equal(after.pending_count, 0);
});

test('activity and probe queries seek real ACKs and pending deliveries separately', async (t) => {
  const { db, call, owner } = await conversationFixture(t);
  const plans = capturePlans(
    db,
    (sql) => sql.includes('AS last_ack_at') || sql.includes('AS membership_cursor'),
  );
  for (const path of ['/agents/presence', '/agents/receiving'])
    assert.equal((await call(path, { key: owner.key })).status, 200);
  assert.equal((await call('/probe')).status, 200);
  assert.equal(plans.length, 3);
  const [presence, receiving, probe] = plans;
  for (const plan of [presence, receiving])
    assert.match(
      plan,
      /SEARCH d USING COVERING INDEX deliveries_recipient_settled_ack \(recipient_id=\? AND settled=\?\)/,
    );
  // SQLite 3.54 calls this INDEX and 3.55 calls it COVERING INDEX. Both the count
  // and oldest pending sequence must search the partial index for this recipient.
  const pending = /SEARCH \w+ USING (?:COVERING )?INDEX deliveries_pending \(recipient_id=\?\)/g;
  assert.equal(receiving.match(pending)?.length, 2, receiving);
  assert.equal(probe.match(pending)?.length, 1, probe);
});
