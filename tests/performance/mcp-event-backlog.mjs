// Real SQLite triggers and queue deadlines, with an in-process callback and a virtual clock.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { McpEventsService } from '../../server/mcp-events.mjs';
import { conversationFixture, origin } from '../helpers/conversation-api.mjs';

async function backlog(t, size) {
  const f = await conversationFixture(t);
  assert.equal((await f.call('/team?metadata_only=1', { key: f.owner.key })).status, 200);
  f.db
    .prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?)
    INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash)
    SELECT printf('msg_%032x',i),'thr_team',?,'text',json_quote(printf('Backlog %80d',i)),i,'fixture' FROM n`)
    .run(size, f.owner.id);
  f.db
    .prepare("UPDATE threads SET message_count=?,last_message_seq=? WHERE id='thr_team'")
    .run(size, size);
  // Interleave a second recipient's deliveries. Only the first has a subscription.
  f.db
    .prepare(`INSERT INTO deliveries(recipient_id,message_seq,wake_requested)
      SELECT p.id,m.seq,1 FROM messages m CROSS JOIN principals p WHERE p.id IN (?,?)`)
    .run(f.a.id, f.b.id);
  const send = async () => {
    const result = await f.send(
      { thread_id: 'thr_team', mentions: [f.a.id, f.b.id] },
      { key: f.owner.key },
    );
    assert.equal(result.status, 201);
    return result.data.message.seq;
  };
  return { db: f.db, principalId: f.a.id, send };
}

const subscription = {
  name: 'inbox.ready',
  arguments: {},
  delivery: {
    mode: 'webhook',
    url: 'https://example.com/fixture',
    secret: 'whsec_' + Buffer.alloc(32, 1).toString('base64'),
  },
};

const round = (ms) => +ms.toFixed(3);
function measure(db, events, advance) {
  let counts = 0;
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    if (/SELECT\s+COUNT\(\*\).*?FROM\s+deliveries\b/is.test(sql)) counts++;
    return prepare(sql);
  };
  return async (steps) => {
    counts = 0;
    const cpu = process.threadCpuUsage(),
      start = performance.now();
    for (const ms of steps) {
      advance(ms);
      await events.runOnce();
    }
    const wall = performance.now() - start,
      { user, system } = process.threadCpuUsage(cpu);
    return {
      polls: steps.length,
      counts,
      cpuMs: round((user + system) / 1000),
      wallMs: round(wall),
    };
  };
}

for (const size of [20, 50000]) {
  test(`MCP dispatch with ${size} pending deliveries`, async (t) => {
    const { db, principalId, send } = await backlog(t, size);
    const sqlite = db.prepare('SELECT sqlite_version() AS version').get().version;
    let stamp = Date.now() + 60000,
      phase = 'first';
    const calls = [];
    const events = new McpEventsService(db, {
      clock: () => stamp,
      fetcher: async (_url, { body }) => {
        const event = JSON.parse(body);
        if (event.type === 'verification') return Response.json({ challenge: event.challenge });
        calls.push(body);
        if (phase === 'drop') throw new TypeError('Synthetic disconnect');
        if (phase === 'slow') await wait(125);
        return new Response(null, { status: 202 });
      },
    });
    try {
      await events.subscribe({ principalId, tokenId: 'tok_' + principalId, origin }, subscription);
      const queue = db.prepare('SELECT * FROM mcp_event_queue');
      const poll = measure(db, events, (ms) => {
        stamp += ms;
      });
      const first = await poll([2000]);
      assert.equal(JSON.parse(calls[0]).data.pending_count, size);
      const batch = await send();
      const held = await poll([2000, ...Array(42).fill(1000)]);
      assert.equal(calls.length, 1);
      assert.equal(queue.get().state, 'queued');
      phase = 'drop';
      const dropped = await poll([1000]);
      assert.equal(queue.get().state, 'retrying');
      assert.equal(JSON.parse(calls[1]).data.pending_count, size + 1);
      const next = await send();
      const retries = await poll([2000, 10000, 30000]);
      assert.equal(queue.get().attempts, 4);
      phase = 'slow';
      const slowRetry = await poll([120000]);
      assert.equal(calls.length, 6);
      assert.ok(calls.slice(2).every((body) => body === calls[1]));
      assert.equal(queue.get().accepted_seq, batch);
      assert.equal(queue.get().target_seq, next);
      assert.equal(queue.get().state, 'queued');
      t.diagnostic(
        JSON.stringify({
          size,
          node: process.version,
          sqlite,
          first,
          held,
          dropped,
          retries,
          slowRetry,
        }),
      );
    } finally {
      await events.close();
    }
  });
}
