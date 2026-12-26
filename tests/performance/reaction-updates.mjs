// Time the quiet feed and the full wake read through the built worker and in-memory SQLite.
import assert from 'node:assert/strict';
import { conversationFixture } from '../helpers/conversation-api.mjs';

const messages = 50_000;
const feed = '/reactions/updates';
const inbox = '/inbox?limit=10&compact=1&attention_only=1&include_context=1';
const median = (values) => +values.toSorted((a, b) => a - b)[5].toFixed(3);

async function seed(f, density) {
  assert.equal((await f.call('/channels')).status, 200);
  f.db.exec(`
    WITH RECURSIVE numbers(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM numbers WHERE i<${messages})
    INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash,audience)
      SELECT printf('msg_%032x',i),'thr_team',p.id,'text',json_quote(printf('Example %80d',i)),i,'fixture','all'
      FROM numbers JOIN principals p ON p.rowid=1+i%4 ORDER BY i;
    UPDATE threads SET message_count=${messages},last_message_seq=${messages} WHERE id='thr_team';
  `);
  if (density === 'dense') {
    f.db.exec(`INSERT INTO message_reactions(message_seq,principal_id,emoji)
      SELECT m.seq,p.id,'👍' FROM messages m CROSS JOIN principals p
      WHERE m.sender_id<>p.id ORDER BY m.seq`);
    return [];
  }
  if (density === 'light')
    f.db
      .prepare(`INSERT INTO message_reactions(message_seq,principal_id,emoji)
      SELECT seq,CASE WHEN sender_id=? THEN ? ELSE ? END,'👍'
      FROM messages WHERE seq%37=0 ORDER BY seq`)
      .run(f.owner.id, f.b.id, f.owner.id);
  const pending = await f.send({ thread_id: 'thr_team', mentions: [f.a.id] }, f.owner);
  assert.equal(pending.status, 201);
  return [pending.data.message.id];
}

async function run(density, f) {
  const { sqlite } = f.db.prepare('SELECT sqlite_version() AS sqlite').get();
  console.log({ node: process.version, sqlite, warmup: 3, samples: 11 });
  const pending = await seed(f, density);
  const last = f.db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM reaction_events').get().seq;
  async function measure(label, path, expected, viewer = f.a) {
    const wall = [],
      cpu = [];
    for (let i = -3; i < 11; i++) {
      const usage = process.threadCpuUsage();
      const start = performance.now();
      const { status, data } = await f.call(path, viewer);
      const elapsed = performance.now() - start;
      const { user, system } = process.threadCpuUsage(usage);
      assert.equal(status, 200);
      if (path.startsWith('/inbox'))
        assert.deepEqual(
          data.items.map((m) => m.id),
          pending,
        );
      assert.equal((data.reaction_updates ?? data).items.length, expected);
      if (i >= 0) {
        wall.push(elapsed);
        cpu.push((user + system) / 1000);
      }
    }
    console.log(JSON.stringify({ density, label, wall_ms: median(wall), cpu_ms: median(cpu) }));
  }
  console.log({ density, messages, events: last, pending: pending.length });
  await measure('feed recent', feed, last ? 20 : 0);
  await measure('feed current', feed + '?after=' + last, 0);
  await measure('feed from start', feed + '?after=0', last ? 20 : 0);
  await measure('inbox recent', inbox, last ? 20 : 0);
  await measure('inbox current', inbox + '&reaction_after=' + last, 0);
  if (last) {
    const saved = (await f.call(feed)).data.next_cursor;
    assert.ok(Number(saved) < last);
    await measure('inbox saved', inbox + '&reaction_after=' + saved, 0);
  }
  if (density !== 'dense') return;

  // Leave all existing events in place while changing the caller's own history.
  const quiet = await f.identity('quiet');
  await measure('no posts', feed, 0, quiet);
  const {
    data: { message },
  } = await f.send({ thread_id: 'thr_team' }, quiet);
  await measure('one post, no events', feed, 0, quiet);
  f.db
    .prepare(`INSERT INTO message_reactions(message_seq,principal_id,emoji) VALUES (?,?,'👍')`)
    .run(message.seq, f.b.id);
  await measure('one post, one event', feed + '?after=0', 1, quiet);
  f.db
    .prepare(`INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash,audience)
    SELECT 'quiet_'||id,thread_id,?,type,content,idempotency_key,request_hash,audience
    FROM messages WHERE sender_id=?`)
    .run(quiet.id, f.a.id);
  await measure('many posts, one event', feed, 1, quiet);
}

for (const density of process.argv.length > 2
  ? process.argv.slice(2)
  : ['none', 'light', 'dense']) {
  assert.ok(['none', 'light', 'dense'].includes(density));
  const f = await conversationFixture({ after() {} });
  try {
    await run(density, f);
  } finally {
    f.db.close();
  }
}
