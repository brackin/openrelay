import { test } from 'node:test';
import assert from 'node:assert/strict';
import { receivingConnections } from '../public/receiving-status.js';
import { agentWakeSummary } from '../public/wake-status.js';
import { readFile } from 'node:fs/promises';

test('an absent Relay wake connection does not imply manual receiving or an inactive external schedule', () => {
  const external = {
    native_wake: { supported: true, configured: false },
    event_wake: { supported: true, configured: false },
    last_checked_at: new Date().toISOString(),
    pending_count: 2,
  };
  assert.equal(agentWakeSummary(external), 'Messages wait for the next check');
  assert.equal(
    agentWakeSummary({ ...external, last_checked_at: null, pending_count: 0 }),
    'Messages wait for the next check',
  );
  assert.equal(
    agentWakeSummary({ ...external, event_wake: { load_error: true } }),
    'Message notification status unavailable',
  );
  assert.equal(
    agentWakeSummary({
      ...external,
      native_wake: { supported: true, configured: true, state: 'accepted', pending_wake_count: 2 },
    }),
    'Notifications: Request accepted — waiting for agent',
  );
});

test('diagnostics and the Settings card read one wake status and agree', () => {
  const routine = (extra) => ({ supported: true, configured: true, ...extra });
  const off = { supported: true, configured: false };
  // [agent, diagnostics label, Settings card text]
  const cases = [
    [
      { native_wake: routine({ state: 'idle' }), event_wake: off },
      'Connected',
      'Receives message notifications',
    ],
    [
      {
        pending_count: 2,
        native_wake: routine({ state: 'accepted', pending_wake_count: 2 }),
        event_wake: off,
      },
      'Connected',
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
      'Messages wait for the next check',
      'Messages wait for the next check',
    ],
    [
      { native_wake: { supported: true, load_error: true }, event_wake: off },
      'Status unavailable',
      'Message notification status unavailable',
    ],
    // The server has no live connection; its notification envelope is not a wake-up.
    [
      { native_wake: off, event_wake: off, notification: { state: 'connected' } },
      'Messages wait for the next check',
      'Messages wait for the next check',
    ],
    // An older server sent its Routine only as wake_webhook.
    [
      { pending_count: 2, wake_webhook: { state: 'accepted' } },
      'Connected',
      'Notifications: Request accepted — waiting for agent',
    ],
    [
      { pending_count: 0, wake_webhook: { state: 'invalid' } },
      'Connected',
      'Receives message notifications',
    ],
    [
      { pending_count: 2, wake_webhook: { state: 'invalid' } },
      'Needs attention',
      'Message notifications need attention',
    ],
    [
      { pending_count: 0, wake_webhook: { state: 'unknown' } },
      'Status unavailable',
      'Message notification status unavailable',
    ],
    [
      { pending_count: 2, wake_webhook: { state: 'disabled' } },
      'Messages wait for the next check',
      'Messages wait for the next check',
    ],
  ];
  for (const [fields, label, card] of cases) {
    const agent = { active: 1, pending_count: 0, ...fields };
    assert.equal(receivingConnections(agent).label, label, JSON.stringify(fields));
    assert.equal(agentWakeSummary(agent), card, JSON.stringify(fields));
  }
  const disabled = receivingConnections({ ...cases[0][0], active: 0, pending_count: 9 });
  assert.deepEqual([disabled.label, disabled.configured], ['Disabled', false]);
});
test('a configured webhook is a wake connection, not proof of message processing', () => {
  const webhook = receivingConnections({
    active: 1,
    wake_webhook: { state: 'accepted' },
    pending_count: 2,
  });
  assert.equal(webhook.configured, true);
  assert.equal(webhook.uncertain, false);
  assert.deepEqual(
    webhook.details.map((item) => [item.label, item.text]),
    [['Routine', 'Request accepted — waiting for agent']],
  );
});
test('advanced receiving diagnostics remain owner-only and send setup and chats to their current pages', async () => {
  const [html, settings, access, diagnostics] = await Promise.all(
    [
      'public/agents.html',
      'public/agents.js',
      'public/access.js',
      'public/receiving-status.js',
    ].map((file) => readFile(file, 'utf8')),
  );
  assert.match(
    html,
    /href="#receiving"/,
    'owner diagnostics remain available from Settings → Agents',
  );
  for (const match of html.matchAll(/<a[^>]*href="#receiving"[^>]*>/g))
    assert.match(match[0], /owner-only/);
  assert.match(html, /id="receiving"[^>]*hidden/);
  assert.match(html, /receiving-status\.css/);
  assert.match(settings, /location\.hash === '#receiving' && isOwner\(\)/);
  assert.match(access, /openWake: \(?agent\)? => \{\s*location\.hash = 'wake-agent='/);
  assert.doesNotMatch(
    diagnostics,
    /createWakeConfig|wake-config\.js/,
    'diagnostics must not instantiate a second webhook form',
  );
});

test('agent notification status is reported as unsupported, never as a live connection', async () => {
  const { build } = await import('esbuild');
  const built = await build({
    entryPoints: ['src/receiving.ts'],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  const { receivingStatus, recordInboxCheck } = await import(
    'data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64')
  );
  const { openDatabase } = await import('../server/sqlite.mjs');
  const { readdir } = await import('node:fs/promises');
  const db = openDatabase(':memory:');
  try {
    for (const file of (await readdir('migrations')).filter((f) => f.endsWith('.sql')).sort())
      await db.exec(await readFile('migrations/' + file, 'utf8'));
    await db.exec(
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
    await db.exec('DROP TABLE agent_receiving_activity');
    assert.doesNotThrow(() => recordInboxCheck({ DB: db }, 'healthy'));
  } finally {
    db.close();
  }
});

test('owner receiving status reports avatars and connection state from keys and owner invitations', async () => {
  const { build } = await import('esbuild');
  const built = await build({
    entryPoints: ['src/receiving.ts'],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  const { receivingStatus } = await import(
    'data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64')
  );
  const { openDatabase } = await import('../server/sqlite.mjs');
  const { readdir } = await import('node:fs/promises');
  const db = openDatabase(':memory:');
  try {
    for (const file of (await readdir('migrations')).filter((f) => f.endsWith('.sql')).sort())
      await db.exec(await readFile('migrations/' + file, 'utf8'));
    await db.exec(`INSERT INTO principals(id,name,kind) VALUES ('owner','Owner','owner'),('alpha','Alpha','agent'),('no-key','No key','agent'),('issuer','Issuer','agent');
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
    await db.exec(`UPDATE tokens SET revoked_at='2026-11-27T00:00:00Z' WHERE principal_id='alpha';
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
    await db.exec(
      "UPDATE pairings SET status='invited',created_by='owner' WHERE id='pair-reconnect'; UPDATE principals SET active=0 WHERE id='alpha'",
    );
    assert.equal(
      (await state('alpha')).connection_state,
      'disabled',
      'an unresolved invitation must not hide a disabled existing identity',
    );
    await db.exec(
      "UPDATE principals SET active=1 WHERE id='alpha'; INSERT INTO tokens(id,principal_id,hash,label,kind) VALUES ('tok-replacement','alpha','replacement-hash','Replacement','access')",
    );
    assert.equal((await state('alpha')).connection_state, 'connected');
  } finally {
    db.close();
  }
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
  const view = receivingConnections(agent);
  assert.equal(view.configured, true);
  assert.equal(view.uncertain, false);
  assert.equal(
    view.details.find((item) => item.label === 'MCP Events').text,
    'Request accepted — waiting for agent',
  );
  assert.equal(
    receivingConnections({ ...agent, event_wake: { supported: true, load_error: true } }).label,
    'Status unavailable',
  );
  assert.equal(
    receivingConnections({ ...agent, event_wake: { supported: true, configured: false } }).label,
    'Messages wait for the next check',
  );
  const failed = receivingConnections({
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
  assert.equal(failed.attention, true);
  assert.equal(receivingConnections({ ...agent, active: 0 }).configured, false);
});
