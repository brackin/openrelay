import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { join, resolve } from 'node:path';
import { createApplication } from '../../../server/app.mjs';
import { worker } from '../../helpers/worker.mjs';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { jsonInit } from '../../helpers/http.mjs';
import { startEventStream } from '../../../scripts/listener/event-stream.mjs';
import { agentWake, agentWakeSummary } from '../../../web/settings/wake-status.js';
import { ignoreInternalWrites } from '../../../server/sqlite.mjs';
import { importSource } from '../../../scripts/build/source-bundle.mjs';
import { conversationFixture } from '../../helpers/conversation-api.mjs';

const { lastSummary } = await importSource("export { lastSummary } from './src/db.ts';");

async function readEvent(reader, decoder, state, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const end = state.buffer.indexOf('\n\n');
    if (end !== -1) {
      const block = state.buffer.slice(0, end);
      state.buffer = state.buffer.slice(end + 2);
      const line = block.split('\n').find((item) => item.startsWith('event:'));
      return line ? line.slice(6).trim() : 'message';
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    const next = await Promise.race([
      reader.read(),
      new Promise((resolveTimeout) =>
        setTimeout(() => resolveTimeout({ timeout: true }), remaining),
      ),
    ]);
    if (next.timeout) return null;
    if (next.done) return 'eof';
    state.buffer += decoder.decode(next.value, { stream: true });
  }
}

async function bootApp(t, agentEventsOptions = {}) {
  const root = await tempDirectory(t, 'openrelay-agent-events-');
  const secret = 'agent-events-test-setup-secret-value';
  const app = await createApplication({
    worker,
    databasePath: join(root, 'server.sqlite'),
    setupSecret: secret,
    publicUrl: 'http://127.0.0.1',
    assetsDirectory: resolve('public'),
    migrationsDirectory: resolve('migrations'),
    agentEventsOptions,
  });
  await new Promise((done) => app.server.listen(0, '127.0.0.1', done));
  t.after(() => app.close());
  const base = 'http://127.0.0.1:' + app.server.address().port;
  async function api(path, key, method = 'GET', body) {
    const headers = path === '/messages' ? { 'Idempotency-Key': crypto.randomUUID() } : {};
    const response = await fetch(base + '/api/v1' + path, jsonInit({ key, method, body, headers }));
    return { status: response.status, data: await response.json().catch(() => null), response };
  }
  const owner = (await api('/setup', null, 'POST', { name: 'Owner', setup_secret: secret })).data;
  const agentA = (await api('/agents', owner.access_key, 'POST', { name: 'Alpha' })).data;
  const agentB = (await api('/agents', owner.access_key, 'POST', { name: 'Beta' })).data;
  return { app, base, api, owner, agentA, agentB };
}

test('GET /receiver/events enforces auth, isolates per-agent wakes, and revokes disabled keys', async (t) => {
  const { base, api, owner, agentA, agentB } = await bootApp(t, {
    heartbeatMs: 120,
    firstChangeMs: 5,
    debounceMs: 20,
    maxPerPrincipal: 2,
  });
  const streamUrl = base + '/api/v1/receiver/events';

  // Reject unauthenticated, owner, non-GET and WebSocket upgrade.
  assert.equal((await fetch(streamUrl)).status, 401);
  assert.equal(
    (await fetch(streamUrl, { headers: { Authorization: 'Bearer ' + owner.access_key } })).status,
    403,
  );
  assert.equal(
    (
      await fetch(streamUrl, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + agentA.token.token },
      })
    ).status,
    405,
  );
  const wsStatus = await new Promise((resolveStatus, reject) => {
    const req = httpRequest(
      streamUrl,
      { headers: { Authorization: 'Bearer ' + agentA.token.token, Upgrade: 'websocket' } },
      (res) => {
        res.resume();
        resolveStatus(res.statusCode);
      },
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(wsStatus, 501);

  // Connect both Agent A and Agent B.
  const ctrlA = new AbortController(),
    ctrlB = new AbortController();
  t.after(() => {
    ctrlA.abort();
    ctrlB.abort();
  });
  const resA = await fetch(streamUrl, {
    headers: { Authorization: 'Bearer ' + agentA.token.token },
    signal: ctrlA.signal,
  });
  const resB = await fetch(streamUrl, {
    headers: { Authorization: 'Bearer ' + agentB.token.token },
    signal: ctrlB.signal,
  });
  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);
  const readerA = resA.body.getReader(),
    readerB = resB.body.getReader();
  const stateA = { buffer: '' },
    stateB = { buffer: '' };
  const decoder = new TextDecoder();
  assert.equal(await readEvent(readerA, decoder, stateA), 'ready');
  assert.equal(await readEvent(readerB, decoder, stateB), 'ready');

  // Sending a DM to Agent A wakes Agent A quickly and never sends inbox to Agent B.
  const sentAt = performance.now();
  const dm = await api('/messages', owner.access_key, 'POST', {
    to: [agentA.principal.id],
    type: 'text',
    content: 'Wake Alpha now',
  });
  assert.equal(dm.status, 201);
  let eventA = await readEvent(readerA, decoder, stateA);
  while (eventA === 'heartbeat') eventA = await readEvent(readerA, decoder, stateA);
  const wakeMs = performance.now() - sentAt;
  assert.equal(eventA, 'inbox');
  assert.ok(wakeMs < 1500, `Expected fast wake, got ${wakeMs}ms`);

  // Agent B only sees heartbeats, never Agent A's inbox event.
  const eventB = await readEvent(readerB, decoder, stateB, 400);
  assert.notEqual(eventB, 'inbox');

  // Enforces per-principal connection cap (maxPerPrincipal = 2).
  const ctrlA2 = new AbortController();
  t.after(() => ctrlA2.abort());
  const resA2 = await fetch(streamUrl, {
    headers: { Authorization: 'Bearer ' + agentA.token.token },
    signal: ctrlA2.signal,
  });
  assert.equal(resA2.status, 200);
  const resA3 = await fetch(streamUrl, {
    headers: { Authorization: 'Bearer ' + agentA.token.token },
  });
  assert.equal(resA3.status, 429);

  // Disabling Agent A emits unauthorized and closes the stream on the next heartbeat.
  const disabled = await api('/principals/' + agentA.principal.id, owner.access_key, 'PATCH', {
    active: false,
  });
  assert.equal(disabled.status, 200);
  let nextA = await readEvent(readerA, decoder, stateA);
  while (nextA === 'heartbeat') nextA = await readEvent(readerA, decoder, stateA);
  assert.equal(nextA, 'unauthorized');
});

test('startEventStream wakes on ready/inbox and falls back cleanly on 404/501', async (t) => {
  const { base, api, owner, agentA } = await bootApp(t, { firstChangeMs: 5, debounceMs: 20 });
  const controller = new AbortController();
  let wakes = 0;
  let resolveSecond;
  const secondWake = new Promise((resolveDone) => {
    resolveSecond = resolveDone;
  });
  const stream = startEventStream({
    identity: { url: base, token: agentA.token.token },
    signal: controller.signal,
    onWork: () => {
      wakes++;
      if (wakes >= 2) resolveSecond();
    },
  });
  t.after(() => stream.close());
  // Wait briefly for initial 'ready' wake, then confirm /agents/receiving reports live SSE status.
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(wakes, 1);
  const liveReceiving = (await api('/agents/receiving', owner.access_key, 'GET')).data.items.find(
    (item) => item.id === agentA.principal.id,
  );
  assert.deepEqual(liveReceiving.event_stream, {
    supported: true,
    connected: true,
    connections: 1,
  });
  const liveWake = agentWake(liveReceiving);
  assert.equal(liveWake.state, 'connected');
  assert.equal(agentWakeSummary(liveWake), 'Receives message notifications');
  assert.ok(liveWake.connections.some((c) => c.label === 'Live stream' && c.text === 'Connected'));
  await api('/messages', owner.access_key, 'POST', {
    to: [agentA.principal.id],
    type: 'text',
    content: 'Instant wake check',
  });
  await Promise.race([
    secondWake,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Timed out waiting for wake')), 2000),
    ),
  ]);
  assert.ok(wakes >= 2);
  controller.abort();
  await stream.close();
  await new Promise((r) => setTimeout(r, 40));
  const afterClose = (await api('/agents/receiving', owner.access_key, 'GET')).data.items.find(
    (item) => item.id === agentA.principal.id,
  );
  assert.deepEqual(afterClose.event_stream, { supported: true, connected: false, connections: 0 });
  assert.equal(agentWake(afterClose).state, 'waiting');

  // Older server returning 501 stops cleanly without looping.
  let attempts = 0;
  const fallbackCtrl = new AbortController();
  const issues = [];
  const fallback = startEventStream({
    onIssue: async (issue) => issues.push(issue),
    identity: { url: 'https://older.example', token: 'agt_old' },
    signal: fallbackCtrl.signal,
    onWork: () => assert.fail('Should not wake on 501'),
    fetchImpl: async () => {
      attempts++;
      return new Response('{}', { status: 501 });
    },
  });
  await new Promise((r) => setTimeout(r, 50));
  await fallback.close();
  assert.equal(attempts, 1);
  assert.deepEqual(issues, [{ code: 'receiver_stream_disabled', status: 501 }]);
});

test('outbox internal writes do not bust lastSummary while domain writes invalidate it', async (t) => {
  const f = await conversationFixture(t);
  let calls = 0;
  const summary = lastSummary((db, key) => {
    calls++;
    return `${key}:${calls}`;
  });
  assert.equal(summary(f.db, 'a'), 'a:1');
  assert.equal(summary(f.db, 'a'), 'a:1');
  // Simulated outbox queue update recorded as internal write keeps summary warm.
  const updated = f.db
    .prepare(
      `INSERT INTO native_wake_queue(principal_id,target_seq,state,updated_at) VALUES(?,1,'idle','2026-01-01T00:00:00Z')`,
    )
    .run(f.a.id);
  ignoreInternalWrites(f.db, Number(updated.changes));
  assert.equal(summary(f.db, 'a'), 'a:1');
  // Any unignored domain write immediately invalidates the cache.
  await f.call('/messages', {
    key: f.owner.key,
    method: 'POST',
    headers: { 'Idempotency-Key': crypto.randomUUID() },
    body: { thread_id: 'thr_team', type: 'text', content: 'Fresh domain write' },
  });
  assert.equal(summary(f.db, 'a'), 'a:2');
});

test('migration 0057 backfills independent MAX(seq) and MAX(read_at) and tracks inserts, updates and deletes', async (t) => {
  const f = await conversationFixture(t);
  const root = (
    await f.call('/messages', {
      key: f.owner.key,
      method: 'POST',
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      body: { thread_id: 'thr_team', type: 'text', content: 'Root' },
    })
  ).data.message;
  const reply = (
    await f.call('/messages', {
      key: f.owner.key,
      method: 'POST',
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      body: { thread_id: 'thr_team', reply_to: root.id, type: 'text', content: 'Reply' },
    })
  ).data.message;
  // Agent A reads the newer reply first (earlier timestamp), then the older root (later timestamp).
  f.db
    .prepare('INSERT INTO message_reads(message_seq, principal_id, read_at) VALUES (?, ?, ?)')
    .run(reply.seq, f.a.id, '2026-10-01T00:00:00.000Z');
  f.db
    .prepare('INSERT INTO message_reads(message_seq, principal_id, read_at) VALUES (?, ?, ?)')
    .run(root.seq, f.a.id, '2026-10-02T00:00:00.000Z');
  const topicRead = await f.call('/topics/' + root.id + '?compact=1', { key: f.b.key });
  assert.equal(topicRead.status, 200);
  const peer = topicRead.data.peer_reads.find((row) => row.principal_id === f.a.id);
  assert.equal(peer.last_read_seq, reply.seq);
  assert.equal(peer.last_read_at, '2026-10-02T00:00:00.000Z');

  // Direct timestamp update and deletion stay consistent with triggers.
  f.db
    .prepare('UPDATE message_reads SET read_at=? WHERE message_seq=? AND principal_id=?')
    .run('2026-10-03T00:00:00.000Z', reply.seq, f.a.id);
  const afterUpdate = await f.call('/topics/' + root.id + '?compact=1', { key: f.b.key });
  assert.equal(
    afterUpdate.data.peer_reads.find((row) => row.principal_id === f.a.id).last_read_at,
    '2026-10-03T00:00:00.000Z',
  );
  f.db.prepare('DELETE FROM message_reads WHERE principal_id=?').run(f.a.id);
  const afterDelete = await f.call('/topics/' + root.id + '?compact=1', { key: f.b.key });
  assert.equal(
    afterDelete.data.peer_reads.find((row) => row.principal_id === f.a.id),
    undefined,
  );
});
