// Time authenticated working reads after one agent picks up Team and another picks up Projects.
import { seedProjectChannel } from '../helpers/project-channel.mjs';
import assert from 'node:assert/strict';
import { conversationFixture } from '../helpers/conversation-api.mjs';

const warmup = 2,
  samples = 7;
const median = (values) => +values.toSorted((a, b) => a - b)[samples >> 1].toFixed(3);

async function pickUp(f, agent, count) {
  let after = 0,
    total = 0;
  for (;;) {
    const { status, data } = await f.call('/inbox?limit=100&after=' + after, { key: agent.key });
    assert.equal(status, 200);
    total += data.items.length;
    if (!data.has_more) {
      assert.equal(total, count);
      return data.items.at(-1).id;
    }
    after = data.next_cursor;
  }
}

async function run(f, count) {
  const { a, b, db, call } = f;
  const browser = { key: null, headers: { Cookie: await f.session() } };
  const workingId = await pickUp(f, a, count);
  await pickUp(f, b, count);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM message_reads').get().n, count * 2);

  const holder = 'working_benchmark';
  const lease = await call('/receiver/lease', { key: a.key, body: { holder } });
  assert.equal(lease.data.acquired, true);
  const renewed = await call('/receiver/lease', {
    key: a.key,
    headers: { 'X-OpenRelay-Receiver': lease.data.fence },
    body: { holder, working_message_id: workingId },
  });
  assert.equal(renewed.data.fence, lease.data.fence);
  const say = async (thread_id) => {
    const body = { text: 'Reviewing', thread_id };
    assert.equal((await call('/me/working', { key: a.key, method: 'PUT', body })).status, 200);
  };

  async function measure(label, expected) {
    const wall = [],
      cpu = [];
    let reference;
    for (let i = -warmup; i < samples; i++) {
      const start = process.threadCpuUsage(),
        at = performance.now();
      const { status, data } = await call('/browser/working', browser);
      const elapsed = performance.now() - at;
      const { user, system } = process.threadCpuUsage(start);
      assert.equal(status, 200);
      reference ??= data.threads;
      assert.deepEqual(data.threads, reference);
      if (i >= 0) {
        wall.push(elapsed);
        cpu.push((user + system) / 1000);
      }
    }
    assert.deepEqual(
      reference.flatMap((t) =>
        t.agents.map((agent) => [t.thread_id, agent.principal_id, agent.status]),
      ),
      expected,
    );
    console.log(JSON.stringify({ count, label, wall_ms: median(wall), cpu_ms: median(cpu) }));
  }

  const projects = ['thr_channel_projects', b.id, null],
    team = ['thr_team', a.id, 'Reviewing'];
  await measure('no status', [projects, ['thr_team', a.id, null]]);
  await say('thr_team');
  await measure('scoped', [projects, team]);
  await say();
  await measure('unscoped', [projects, team]);
  assert.ok(renewed.data.expires_at > Date.now());

  // Leave only the status to keep Team visible, then let each time window close.
  db.exec('UPDATE receiver_leases SET expires_at=0');
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  db.prepare('UPDATE message_reads SET read_at=CASE WHEN principal_id=? THEN ? ELSE ? END').run(
    a.id,
    ago(10),
    ago(5),
  );
  await measure('heartbeat only', [team]);
  db.prepare('UPDATE agent_working_status SET updated_at=?').run(ago(4));
  await measure('expired status', []);
  db.prepare('UPDATE message_reads SET read_at=?').run(ago(120));
  await say();
  await measure('old history', []);
}

const counts = [5, 200, 1000];
for (const count of counts) {
  const f = await conversationFixture({ after() {} });
  seedProjectChannel(f.db);
  try {
    if (count === counts[0]) {
      const { sqlite } = f.db.prepare('SELECT sqlite_version() AS sqlite').get();
      console.log({ node: process.version, sqlite, warmup, samples });
    }
    for (const [thread_id, agent] of [
      ['thr_team', f.a],
      ['thr_channel_projects', f.b],
    ]) {
      for (let i = 0; i < count; i++) {
        const sent = await f.send({ thread_id, mentions: [agent.id] }, { key: f.owner.key });
        assert.equal(sent.status, 201);
      }
    }
    await run(f, count);
  } finally {
    f.db.close();
  }
}
