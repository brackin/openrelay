// Count durable SQLite writes for the actual HTTP batch route on an isolated temporary database.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../server/sqlite.mjs';
import { conversationFixture } from '../helpers/conversation-api.mjs';

// The WAL has a 32-byte header. Each frame has a 24-byte header and one page.
// A nonzero database size at offset four in the frame header marks a commit.
function countWrites(path) {
  const wal = readFileSync(path + '-wal');
  if (!wal.length) return { commits: 0, frames: 0 };
  const stride = 24 + wal.readUInt32BE(8);
  const frames = (wal.length - 32) / stride;
  assert.ok(Number.isInteger(frames));
  let commits = 0;
  for (let i = 0; i < frames; i++) {
    if (wal.readUInt32BE(32 + i * stride + 4)) commits++;
  }
  return { commits, frames };
}

async function measure(f, path, ids) {
  const disk = f.env.DB;
  const samples = { first: [], replay: [] };
  for (let i = -2; i < 5; i++) {
    disk.exec('UPDATE deliveries SET acked_at=NULL');
    let initial;
    for (const phase of ['first', 'replay']) {
      assert.equal(disk.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
      const start = performance.now();
      const { status, data } = await f.call('/inbox/ack', { body: { message_ids: ids } });
      const ms = performance.now() - start;
      assert.equal(status, 200);
      assert.deepEqual(data.not_delivered, []);
      assert.deepEqual(
        data.acked.map((item) => item.message_id),
        ids,
      );
      if (initial) assert.deepEqual(data, initial);
      initial = data;
      if (i >= 0) samples[phase].push({ ...countWrites(path), ms });
    }
  }
  for (const [phase, values] of Object.entries(samples)) {
    const median = (key) => values.map((v) => v[key]).sort((a, b) => a - b)[2];
    console.log(
      JSON.stringify({
        ids: ids.length,
        phase,
        commits: median('commits'),
        frames: median('frames'),
        wall_ms: +median('ms').toFixed(3),
      }),
    );
  }
}

const f = await conversationFixture({ after() {} });
const directory = mkdtempSync(join(tmpdir(), 'openrelay-ack-'));
const path = join(directory, 'fixture.sqlite');
try {
  assert.equal((await f.call('/team?metadata_only=1')).status, 200);
  f.db.exec(`
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<50)
    INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash)
      SELECT printf('msg_%032x',i),'thr_team','grok','text',json_quote('Example'),i,'fixture' FROM n;
    INSERT INTO deliveries(recipient_id,message_seq,wake_requested) SELECT 'muse',seq,1 FROM messages;
    UPDATE threads SET message_count=50,last_message_seq=50 WHERE id='thr_team';
  `);
  const ids = f.db
    .prepare('SELECT id FROM messages ORDER BY seq')
    .all()
    .map((row) => row.id);
  assert.equal(ids.length, 50);
  // Keep the fixture's identities and worker, switch the requests to a real WAL file.
  f.db.prepare('VACUUM INTO ?').run(path);
  f.env.DB = openDatabase(path);
  f.env.DB.exec('PRAGMA wal_autocheckpoint=0');
  assert.equal(f.env.DB.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(f.env.DB.prepare('PRAGMA synchronous').get().synchronous, 2);
  const { sqlite } = f.env.DB.prepare('SELECT sqlite_version() AS sqlite').get();
  console.log({ node: process.version, sqlite, warmup: 2, samples: 5 });
  for (const size of [1, 10, 50]) await measure(f, path, ids.slice(0, size));
} finally {
  if (f.env.DB !== f.db) f.env.DB.close();
  f.db.close();
  rmSync(directory, { recursive: true, force: true });
}
