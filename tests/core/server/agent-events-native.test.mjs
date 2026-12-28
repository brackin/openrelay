import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentEventsService } from '../../../server/sse-hub.mjs';
import { nativeServer } from '../../helpers/native-server.mjs';
import { jsonInit } from '../../helpers/http.mjs';
import { startEventStream } from '../../../scripts/listener/event-stream.mjs';
import { agentWake, agentWakeSummary } from '../../../web/settings/wake-status.js';
import { ignoreInternalWrites } from '../../../server/sqlite.mjs';
import { importSource } from '../../../scripts/build/source-bundle.mjs';
import { conversationFixture } from '../../helpers/conversation-api.mjs';

const { lastSummary } = await importSource("export { lastSummary } from './src/db.ts';");

test('receiver wakes visit only addressed tokens and heartbeats recheck every token', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const service = new AgentEventsService({ heartbeatMs: 1000 });
  t.after(() => service.close());
  const authorize = t.mock.fn(() => true);
  const connect = (principal, token) => service.connect(principal, token, authorize);
  const a = await connect('recipient', 'shared');
  const b = await connect('recipient', 'shared');
  const c = await connect('recipient', 'other');
  const idle = await connect('idle', 'unrelated');
  const deliveries = t.mock.method(service, 'deliverGroup');
  authorize.mock.resetCalls();
  service.notify(['recipient', 'recipient', 'offline']);
  await service.flush();
  assert.equal(deliveries.mock.callCount(), 2);
  assert.equal(authorize.mock.callCount(), 2);
  t.mock.timers.tick(1000);
  await service.pending;
  assert.equal(authorize.mock.callCount(), 5);
  await service.close();
  for (const stream of [a, b, c, idle]) {
    const events = (await stream.text()).match(/^event: .+$/gm);
    assert.deepEqual(events, [
      'event: ready',
      ...(stream === idle ? [] : ['event: inbox']),
      'event: heartbeat',
    ]);
  }
});

function eventReader(response) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  return async () => {
    while (!buffer.includes('\n\n')) {
      const { done, value } = await reader.read();
      if (done) return 'eof';
      buffer += value;
    }
    const end = buffer.indexOf('\n\n');
    const event = /^event: (.*)$/m.exec(buffer.slice(0, end))?.[1];
    buffer = buffer.slice(end + 2);
    return event;
  };
}

async function bootApp(t, agentEventsOptions) {
  const { app, url: base, secret } = await nativeServer(t, { agentEventsOptions });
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
  const signal = AbortSignal.any([t.signal, AbortSignal.timeout(5000)]);
  const connect = (agent) =>
    fetch(streamUrl, {
      headers: { Authorization: 'Bearer ' + agent.token.token },
      signal,
    });
  const resA = await connect(agentA),
    resB = await connect(agentB);
  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);
  const readA = eventReader(resA),
    readB = eventReader(resB);
  assert.equal(await readA(), 'ready');
  assert.equal(await readB(), 'ready');

  // Sending a DM to Agent A wakes Agent A quickly and never sends inbox to Agent B.
  const sentAt = performance.now();
  const dm = await api('/messages', owner.access_key, 'POST', {
    to: [agentA.principal.id],
    type: 'text',
    content: 'Wake Alpha now',
  });
  assert.equal(dm.status, 201);
  let eventA = await readA();
  while (eventA === 'heartbeat') eventA = await readA();
  const wakeMs = performance.now() - sentAt;
  assert.equal(eventA, 'inbox');
  assert.ok(wakeMs < 1500, `Expected fast wake, got ${wakeMs}ms`);

  // Agent B only sees heartbeats, never Agent A's inbox event.
  assert.equal(await readB(), 'heartbeat');

  // Enforces per-principal connection cap (maxPerPrincipal = 2).
  assert.equal((await connect(agentA)).status, 200);
  assert.equal((await connect(agentA)).status, 429);

  // Disabling Agent A emits unauthorized and closes the stream on the next heartbeat.
  const disabled = await api('/principals/' + agentA.principal.id, owner.access_key, 'PATCH', {
    active: false,
  });
  assert.equal(disabled.status, 200);
  let nextA = await readA();
  while (nextA === 'heartbeat') nextA = await readA();
  assert.equal(nextA, 'unauthorized');
});

test(
  'startEventStream wakes on ready/inbox and falls back cleanly on 501',
  { timeout: 10000 },
  async (t) => {
    const { app, base, api, owner, agentA } = await bootApp(t, {
      firstChangeMs: 5,
      debounceMs: 20,
    });
    const controller = new AbortController();
    let wakes = 0;
    const ready = Promise.withResolvers(),
      inbox = Promise.withResolvers();
    const stream = startEventStream({
      identity: { url: base, token: agentA.token.token },
      signal: controller.signal,
      onWork: () => {
        wakes++;
        if (wakes === 1) ready.resolve();
        else inbox.resolve();
      },
    });
    t.after(() => stream.close());
    await ready.promise;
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
    assert.equal(agentWakeSummary(liveWake), 'Automatic notifications are on');
    assert.ok(
      liveWake.connections.some((c) => c.label === 'Live stream' && c.text === 'Connected'),
    );
    await api('/messages', owner.access_key, 'POST', {
      to: [agentA.principal.id],
      type: 'text',
      content: 'Instant wake check',
    });
    await inbox.promise;
    assert.ok(wakes >= 2);
    controller.abort();
    await stream.close();
    while (app.agentEvents.connectionCount(agentA.principal.id))
      await delay(5, undefined, { signal: t.signal });
    const afterClose = (await api('/agents/receiving', owner.access_key, 'GET')).data.items.find(
      (item) => item.id === agentA.principal.id,
    );
    assert.deepEqual(afterClose.event_stream, {
      supported: true,
      connected: false,
      connections: 0,
    });
    assert.equal(agentWake(afterClose).state, 'waiting');

    // Older server returning 501 stops cleanly without looping.
    let attempts = 0;
    const issue = Promise.withResolvers();
    const fallback = startEventStream({
      onIssue: async (value) => issue.resolve(value),
      identity: { url: 'https://older.example', token: 'agt_old' },
      signal: t.signal,
      onWork: () => assert.fail('Should not wake on 501'),
      fetchImpl: async () => {
        attempts++;
        return new Response('{}', { status: 501 });
      },
    });
    assert.deepEqual(await issue.promise, { code: 'receiver_stream_disabled', status: 501 });
    await fallback.close();
    assert.equal(attempts, 1);
  },
);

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
