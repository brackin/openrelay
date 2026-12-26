// Measure the owner close route and an immediate repeat on a disposable WAL database.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../server/sqlite.mjs';
import { conversationFixture } from '../helpers/conversation-api.mjs';

const samples = 5;
const warmup = 1;

async function seed(f, { archived, messages, pendingPercent }) {
  assert.equal((await f.call('/channels', f.owner)).status, 200);
  const db = f.env.DB;
  // Each pair gets a fresh topic. Rotate the original four senders and broadcast to everyone else.
  db.exec(`
    BEGIN;
    WITH RECURSIVE numbers(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM numbers WHERE i<${messages * (warmup + samples)}),
    numbered AS (SELECT i, CASE WHEN (i-1)%${messages}<>0 THEN printf('msg_%032x',i-(i-1)%${messages}) END AS root FROM numbers)
    INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash,topic_root_id,reply_to,audience)
      SELECT printf('msg_%032x',i),'thr_team',p.id,'text',json_quote('Example'),i,'fixture',root,root,'all'
      FROM numbered JOIN principals p ON p.rowid=1+i%4 ORDER BY i;
    UPDATE threads SET message_count=(SELECT COUNT(*) FROM messages),last_message_seq=(SELECT MAX(seq) FROM messages)
      WHERE id='thr_team';
    INSERT INTO deliveries(message_seq,recipient_id,acked_at)
      SELECT m.seq,p.id,CASE WHEN p.kind='agent' AND m.seq%100>=${pendingPercent} THEN '2025-01-02T11:10:00.000Z' END
      FROM messages m CROSS JOIN principals p WHERE p.id<>m.sender_id;
    WITH RECURSIVE old(i) AS (SELECT 1 WHERE ${archived}>0 UNION ALL SELECT i+1 FROM old WHERE i<${archived})
    INSERT INTO principals(id,name,kind,active,archived_at)
      SELECT 'old_'||i,'Old agent '||i,'agent',0,'2025-01-01T12:00:00.000Z' FROM old;
    COMMIT;
  `);
  return db.prepare('SELECT id FROM messages WHERE topic_root_id IS NULL ORDER BY seq').all();
}

async function close(f, id) {
  const cpu = process.threadCpuUsage();
  const start = performance.now();
  const { status, data } = await f.call('/topics/' + id + '/closed', {
    key: f.owner.key,
    method: 'PUT',
    body: { closed: true },
  });
  const wall = performance.now() - start;
  const { user, system } = process.threadCpuUsage(cpu);
  assert.equal(status, 200);
  assert.equal(data.closed, true);
  assert.equal(data.topic_root_id, id);
  return { wall, cpu: (user + system) / 1000 };
}

function median(times) {
  const ms = (key) =>
    +times
      .map((v) => v[key])
      .sort((a, b) => a - b)
      [Math.floor(samples / 2)].toFixed(3);
  return { wall_ms: ms('wall'), cpu_ms: ms('cpu') };
}

async function measure(options) {
  const f = await conversationFixture({ after() {} });
  const dir = mkdtempSync(join(tmpdir(), 'openrelay-topic-close-'));
  try {
    for (let i = 3; i < options.agents; i++) await f.identity('agent_' + i);
    const path = join(dir, 'fixture.sqlite');
    f.db.prepare('VACUUM INTO ?').run(path);
    const db = (f.env.DB = openDatabase(path));
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    const roots = await seed(f, options);
    assert.equal(roots.length, warmup + samples);
    const pending =
      db.prepare(`SELECT COUNT(*) AS n FROM deliveries d JOIN principals p ON p.id=d.recipient_id
      WHERE p.kind='agent' AND d.acked_at IS NULL`);
    const total = pending.get().n;
    const { agents, messages, pendingPercent } = options;
    // Every hundredth message is from the owner. Three of every four are from agents.
    const expected =
      pendingPercent === 100
        ? messages * agents - (3 * messages) / 4
        : (messages * agents * pendingPercent) / 100;
    assert.equal(total, expected * roots.length);
    const first = [],
      repeat = [];
    for (const { id } of roots) {
      first.push(await close(f, id));
      repeat.push(await close(f, id));
    }
    assert.equal(pending.get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM deliveries WHERE settled=1').get().n, total);
    assert.equal(
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM deliveries WHERE recipient_id='owner' AND acked_at IS NOT NULL",
        )
        .get().n,
      0,
    );
    console.log(
      JSON.stringify({
        node: process.version,
        sqlite: db.prepare('SELECT sqlite_version() AS version').get().version,
        warmup,
        samples,
        ...options,
        pending: total / roots.length,
        close: median(first.slice(warmup)),
        repeat: median(repeat.slice(warmup)),
      }),
    );
  } finally {
    if (f.env.DB !== f.db) f.env.DB.close();
    f.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

await measure({ agents: 3, archived: 0, messages: 20, pendingPercent: 100 });
for (const [agents, archived] of [
  [3, 196],
  [3, 0],
  [31, 0],
]) {
  for (const pendingPercent of [1, 100, 0])
    await measure({ agents, archived, messages: 1000, pendingPercent });
}
