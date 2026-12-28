import { readFile } from 'node:fs/promises';
import { conversationFixture } from '../../helpers/conversation-api.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentStatus } from '../../../web/settings/settings-session.js';
import { agentWake, agentWakeSummary } from '../../../web/settings/wake-status.js';
import { importSource } from '../../../scripts/build/source-bundle.mjs';
import { migrate, openDatabase } from '../../../server/sqlite.mjs';
import { NativeWakeDispatcher } from '../../../server/wake-dispatcher.mjs';
import { McpEventsService } from '../../../server/mcp-events.mjs';
import { capturePlans } from '../../helpers/query-plans.mjs';

function receivingStatusForTest(agent) {
  return agentStatus({ ...agent, connection_state: agent.active ? 'connected' : 'disabled' }, true);
}

test('diagnostics and the Settings card read one wake status and agree', () => {
  const routine = (extra) => ({ supported: true, configured: true, ...extra });
  const off = { supported: true, configured: false };
  // [agent, diagnostics label, Settings card text]
  const cases = [
    [
      { native_wake: routine({ state: 'idle' }), event_wake: off },
      'Notifications set up',
      'Receives message notifications',
    ],
    [
      {
        pending_count: 2,
        native_wake: routine({ state: 'accepted', pending_wake_count: 2 }),
        event_wake: off,
      },
      'Notifications set up',
      'Notifications: Request accepted — waiting for agent',
    ],
    [
      {
        pending_count: 2,
        native_wake: routine({ state: 'failed', pending_wake_count: 2 }),
        event_wake: off,
      },
      'Needs attention',
      'Message notifications need attention',
    ],
    [
      { native_wake: off, event_wake: off },
      'Checks when asked',
      'Messages wait for the next check',
    ],
    [
      { native_wake: { supported: true, load_error: true }, event_wake: off },
      'Status unavailable',
      'Message notification status unavailable',
    ],
    [
      {
        native_wake: off,
        event_wake: off,
        last_checked_at: new Date().toISOString(),
        pending_count: 2,
      },
      'Checks when asked',
      'Messages wait for the next check',
    ],
    // The server has no live connection; its notification envelope is not a wake-up.
    [
      { native_wake: off, event_wake: off, notification: { state: 'connected' } },
      'Checks when asked',
      'Messages wait for the next check',
    ],
  ];
  for (const [fields, label, card] of cases) {
    const agent = { active: 1, pending_count: 0, ...fields };
    assert.equal(receivingStatusForTest(agent).label, label, JSON.stringify(fields));
    assert.equal(agentWakeSummary(agentWake(agent)), card, JSON.stringify(fields));
  }
  const disabled = receivingStatusForTest({ ...cases[0][0], active: 0, pending_count: 9 });
  assert.equal(disabled.label, 'Disabled');
  assert.equal(disabled.wake, undefined);
});
const { receivingStatus, recordInboxCheck } = await importSource(
  "export * from './src/delivery/receiving.ts';",
);

function receivingDatabase(t) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  migrate(db, 'migrations');
  return db;
}

test('one receiving page shares the attention index across wake services and preserves per-agent status', async (t) => {
  const { db, env, a, b, owner, createMessage } = await conversationFixture(t);
  const native = new NativeWakeDispatcher(db);
  const events = new McpEventsService(db, {
    fetcher: async (_, { body }) => Response.json({ challenge: JSON.parse(body).challenge }),
  });
  const url = 'https://receiver.example.com/inbox';
  await native.configure(a.id, { provider: 'webhook', url, token: 'fixture-native-token' });
  await events.subscribe(
    { principalId: a.id, tokenId: 'tok_' + a.id, origin: 'https://mail.example.com' },
    {
      name: 'inbox.ready',
      arguments: {},
      delivery: { mode: 'webhook', url, secret: 'whsec_' + Buffer.alloc(32, 1).toString('base64') },
    },
  );
  const quiet = await createMessage({ thread_id: 'thr_team' }, owner);
  db.prepare('UPDATE deliveries SET wake_requested=0 WHERE message_seq=?').run(quiet.seq);
  db.prepare("UPDATE messages SET created_at='2000-01-01T00:00:00Z' WHERE seq=?").run(quiet.seq);
  const addressed = await createMessage({ to: [a.id] }, owner);
  db.exec(`INSERT INTO messages(seq,id,thread_id,sender_id,type,content,idempotency_key,request_hash)
    VALUES(9007199254740993,'wide','thr_team','owner','text','"Example"','wide','hash')`);
  db.prepare(
    'INSERT INTO deliveries(recipient_id,message_seq,wake_requested) VALUES (?,9007199254740993,1)',
  ).run(b.id);
  const plans = capturePlans(
    db,
    (sql) => sql.includes('FROM deliveries') && sql.includes('wake_requested=1'),
  );
  const read = () => receivingStatus({ ...env, NATIVE_WAKE: native, MCP_EVENTS: events });
  const { items } = await read();
  assert.equal(plans.length, 1);
  assert.match(plans[0], /deliveries_pending_attention \(recipient_id=\? AND message_seq>\?\)/);
  for (const agent of items) {
    assert.deepEqual(agent.native_wake, await native.status(agent.id));
    assert.deepEqual(agent.event_wake, await events.status(agent.id));
    assert.equal(agent.oldest_pending.id, quiet.id);
  }
  const first = items.find((agent) => agent.id === a.id);
  assert.equal(first.pending_count, 2);
  assert.equal(first.native_wake.pending_wake_count, 1);
  assert.equal(first.event_wake.active_subscriptions, 1);
  assert.equal(first.event_wake.pending_count, 1);
  assert.equal(first.native_wake.stalled, false, 'quiet deliveries do not start the stall timer');
  db.prepare("UPDATE messages SET created_at='2001-01-01T00:00:00Z' WHERE seq=?").run(
    addressed.seq,
  );
  const aged = (await read()).items.find((agent) => agent.id === a.id);
  assert.equal(aged.native_wake.stalled, true);
  assert.equal(aged.event_wake.subscriptions[0].stalled, true);
  const wide = items.find((agent) => agent.id === b.id);
  assert.equal(wide.native_wake.pending_wake_count, 1);
  assert.equal(wide.event_wake.pending_count, 0);
  assert.ok(!JSON.stringify(items).includes(url));

  db.prepare("UPDATE deliveries SET acked_at='handled' WHERE message_seq=?").run(addressed.seq);
  db.prepare('UPDATE tokens SET revoked_at=? WHERE principal_id=?').run(
    new Date().toISOString(),
    a.id,
  );
  const refreshed = (await read()).items;
  const after = refreshed.find((agent) => agent.id === a.id);
  assert.equal(after.pending_count, 1);
  assert.equal(after.native_wake.pending_wake_count, 0);
  assert.equal(after.event_wake.subscriptions[0].state, 'revoked');
  // Simulate an unavailable shared count. Standalone reads can still report each backlog.
  db.exec('DROP INDEX deliveries_pending_attention');
  assert.deepEqual((await read()).items, refreshed);
});

test('a failed status page isolates unavailable agents from the remaining observations', async (t) => {
  const { env, a, b } = await conversationFixture(t);
  const service = {
    statusPage() {
      throw new Error('one failed row');
    },
    status(id) {
      if (id === a.id) throw new Error('private configuration');
      if (id === b.id) return Promise.reject(new Error('unavailable'));
      return Promise.resolve({ supported: true, configured: false });
    },
  };
  const { items } = await receivingStatus({ ...env, NATIVE_WAKE: service });
  for (const item of items) {
    assert.equal(item.event_wake, null);
    assert.deepEqual(
      item.native_wake,
      item.id === a.id || item.id === b.id
        ? { supported: true, load_error: true, state: 'unavailable' }
        : { supported: true, configured: false },
    );
  }
});

test('agent notification status is reported as unsupported, never as a live connection', async (t) => {
  const db = receivingDatabase(t);
  db.exec(
    "INSERT INTO principals(id,name,kind) VALUES ('healthy','Healthy','agent'); INSERT INTO principals(id,name,kind,active) VALUES ('disabled','Disabled','agent',0)",
  );
  const result = await receivingStatus({ DB: db });
  assert.deepEqual(result.items.find((p) => p.id === 'healthy').notification, {
    state: 'unsupported',
    connections: null,
    last_heartbeat_at: null,
  });
  assert.equal(result.items.find((p) => p.id === 'disabled').notification.state, 'disabled');
  // Missing observability storage must not reject successful inbox access.
  db.exec('DROP TABLE agent_receiving_activity');
  assert.doesNotThrow(() => recordInboxCheck({ DB: db }, 'healthy'));
});

test('owner receiving status reports avatars and connection state from keys and owner invitations', async (t) => {
  const db = receivingDatabase(t);
  db.exec(`INSERT INTO principals(id,name,kind) VALUES ('owner','Owner','owner'),('alpha','Alpha','agent'),('no-key','No key','agent'),('issuer','Issuer','agent');
   INSERT INTO principals(id,name,kind,active,avatar) VALUES ('invited','Invited','agent',0,'preset:dots');
   INSERT INTO tokens(id,principal_id,hash,label,kind) VALUES ('tok-alpha','alpha','alpha-hash','Test','access');
   INSERT INTO pairings(id,principal_id,created_by,code_hash,token_id,expires_at,status) VALUES ('pair-new','invited','owner','new-hash','tok-new','2099-01-01T00:00:00Z','invited')`);
  const state = async (id) =>
    (await receivingStatus({ DB: db })).items.find((item) => item.id === id);
  assert.equal((await state('alpha')).connection_state, 'connected');
  assert.equal((await state('invited')).connection_state, 'invited');
  assert.equal((await state('invited')).avatar, 'preset:dots');
  assert.equal((await state('no-key')).connection_state, 'not_connected');
  assert.equal((await state('no-key')).avatar, null);
  // A reconnect invitation shows while the old key is revoked, without restoring access.
  db.exec(`UPDATE tokens SET revoked_at='2026-11-27T00:00:00Z' WHERE principal_id='alpha';
   INSERT INTO pairings(id,principal_id,created_by,code_hash,token_id,expires_at,status) VALUES ('pair-reconnect','alpha','owner','reconnect-hash','tok-replacement','2099-01-01T00:00:00Z','invited')`);
  for (const [status, expires, created_by, expected] of [
    ['invited', '2099-01-01T00:00:00Z', 'owner', 'invited'],
    ['invited', '2000-01-01T00:00:00Z', 'owner', 'not_connected'],
    ['rejected', '2099-01-01T00:00:00Z', 'owner', 'not_connected'],
    ['pending', '2099-01-01T00:00:00Z', 'owner', 'not_connected'],
    ['invited', '2099-01-01T00:00:00Z', 'issuer', 'not_connected'],
  ]) {
    db.prepare(
      "UPDATE pairings SET status=?,expires_at=?,created_by=? WHERE id='pair-reconnect'",
    ).run(status, expires, created_by);
    assert.equal(
      (await state('alpha')).connection_state,
      expected,
      [status, expires, created_by].join(' '),
    );
  }
  db.exec(
    "UPDATE pairings SET status='invited',created_by='owner' WHERE id='pair-reconnect'; UPDATE principals SET active=0 WHERE id='alpha'",
  );
  assert.equal(
    (await state('alpha')).connection_state,
    'disabled',
    'an unresolved invitation must not hide a disabled existing identity',
  );
  db.exec(
    "UPDATE principals SET active=1 WHERE id='alpha'; INSERT INTO tokens(id,principal_id,hash,label,kind) VALUES ('tok-replacement','alpha','replacement-hash','Replacement','access')",
  );
  assert.equal((await state('alpha')).connection_state, 'connected');
});

test('native and MCP Events diagnostics agree with saved configuration and never infer absence from failed observation', () => {
  const agent = {
    active: 1,
    pending_count: 2,
    notification: { state: 'unsupported' },
    native_wake: { supported: true, configured: false },
    event_wake: {
      supported: true,
      configured: true,
      pending_wake_count: 2,
      subscriptions: [{ state: 'accepted' }],
    },
  };
  const view = receivingStatusForTest(agent);
  assert.equal(view.label, 'Notifications set up');
  assert.equal(
    view.wake.connections.find((item) => item.label === 'MCP Events').text,
    'Request accepted — waiting for agent',
  );
  assert.equal(
    receivingStatusForTest({ ...agent, event_wake: { supported: true, load_error: true } }).label,
    'Status unavailable',
  );
  assert.equal(
    receivingStatusForTest({ ...agent, event_wake: { supported: true, configured: false } }).label,
    'Checks when asked',
  );
  const failed = receivingStatusForTest({
    ...agent,
    event_wake: null,
    native_wake: {
      supported: true,
      configured: true,
      automatic_wake: false,
      state: 'failed',
      pending_wake_count: 2,
    },
  });
  assert.equal(failed.label, 'Needs attention');
  assert.equal(failed.wake.state, 'attention');
  assert.equal(failed.wake.connections[0].text, 'Needs attention');
});

test('the receiving contract describes the revision used for guarded edits', async (t) => {
  const f = await conversationFixture(t);
  const response = await f.call('/agents/receiving?known_items=full', { key: f.owner.key });
  assert.equal(response.status, 200);
  const { items, items_version } = response.data;
  const schema = JSON.parse(await readFile('public/openapi.json', 'utf8')).paths[
    '/agents/receiving'
  ].get.responses['200'].content['application/json'].schema;
  const full = schema.anyOf.find((s) => s.properties.items);
  assert.ok(full.properties.items.items.required.includes('revision'));
  for (const agent of items) assert.ok(Number.isInteger(agent.revision));
  const next = await f.call('/agents/receiving?known_items=' + items_version, { key: f.owner.key });
  assert.equal(next.data.unchanged, true);
  assert.equal(next.data.items, undefined);
});

test('owners see enrollment capacity before activating another new agent', async (t) => {
  const f = await conversationFixture(t, { onlyOwner: true });
  const status = async () =>
    (await f.call('/agents/receiving', { key: f.owner.key })).data.full_channels;
  assert.equal(await status(), undefined);
  for (let i = 0; i < 31; i++)
    assert.equal(
      (await f.call('/agents', { key: f.owner.key, body: { name: 'Member ' + i } })).status,
      201,
    );
  assert.deepEqual(await status(), ['Team']);
  assert.equal((await f.send({ thread_id: 'thr_team' }, f.owner)).status, 201);
});
