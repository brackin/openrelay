// Time owner activity reads and delivery writes on a disposable, on-disk native server.
import assert from 'node:assert/strict';
import { deliveryFixture } from '../helpers/native-server.mjs';
import { jsonInit } from '../helpers/http.mjs';

const agents = 3;
const earlier = '2024-08-01T10:00:00.000Z';
const closed = '2024-08-01T11:00:00.000Z';
const later = '2024-08-01T12:00:00.000Z';

function timer() {
  const cpu = process.threadCpuUsage();
  const start = performance.now();
  return () => {
    const elapsed = performance.now() - start;
    const { user, system } = process.threadCpuUsage(cpu);
    return { wall_ms: +elapsed.toFixed(3), cpu_ms: (user + system) / 1000 };
  };
}

async function sessions({ call, owner, url }) {
  let agentKey;
  for (let i = 0; i < agents; i++) {
    const agent = await call('/agents', owner.access_key, { name: 'Example ' + i });
    agentKey ??= agent.token.token;
  }
  const login = await fetch(
    url + '/api/v1/session',
    jsonInit({
      body: { access_key: owner.access_key },
      headers: { Origin: 'http://127.0.0.1' },
    }),
  );
  assert.equal(login.status, 200);
  await login.json();
  const headers = { Cookie: login.headers.get('set-cookie').split(';')[0] };
  const get = async (path) => {
    const response = await fetch(url + '/api/v1' + path, { headers });
    assert.equal(response.status, 200);
    return response.json();
  };
  await get('/team?metadata_only=1');
  return { get, probe: () => call('/probe', agentKey) };
}

async function measure(db, read, check) {
  // Drop unpinned SQLite pages before the first request. The OS cache may still be warm.
  db.exec('PRAGMA shrink_memory');
  const samples = [];
  let first;
  for (let i = -3; i < 11; i++) {
    const stop = timer();
    const result = await read();
    const elapsed = stop();
    check(result);
    first ??= elapsed;
    if (i >= 0) samples.push(elapsed);
  }
  const median = (key) => samples.map((item) => item[key]).sort((a, b) => a - b)[5];
  return { first, wall_ms: median('wall_ms'), cpu_ms: median('cpu_ms') };
}

async function activity({ db, get, probe }, state, { ack = null, pending = 0 } = {}) {
  const presence = await measure(
    db,
    () => get('/agents/presence'),
    ({ items }) => {
      assert.equal(items.length, agents);
      for (const item of items) assert.equal(item.last_active_at, ack);
    },
  );
  const receiving = await measure(
    db,
    () => get('/agents/receiving'),
    ({ items }) => {
      assert.equal(items.length, agents);
      for (const item of items) {
        assert.equal(item.last_ack_at, ack);
        assert.equal(item.pending_count, pending);
        assert.equal(item.oldest_pending?.seq, pending ? 1 : undefined);
      }
    },
  );
  const agentProbe = await measure(db, probe, (result) =>
    assert.equal(result.pending, pending > 0),
  );
  console.log(JSON.stringify({ state, presence, receiving, probe: agentProbe }));
}

function write(db, operation, sql) {
  const stop = timer();
  db.exec(sql);
  const elapsed = stop();
  const indexes = db
    .prepare(`SELECT name, sum(pgsize) AS bytes FROM dbstat
    WHERE name LIKE 'deliveries%ack' GROUP BY name`)
    .all();
  console.log(JSON.stringify({ operation, ...elapsed, indexes }));
}

async function run(f, messages) {
  // The synchronous fixture inserts can outlast the server's default idle timeout.
  f.app.server.keepAliveTimeout = 60_000;
  const db = f.app.database;
  const fixture = { db, ...(await sessions(f)) };
  // Node can dynamically link a different SQLite version than process.versions.sqlite.
  const { sqlite } = db.prepare('SELECT sqlite_version() AS sqlite').get();
  console.log(JSON.stringify({ messages, agents, sqlite }));
  db.exec(`
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<${messages})
    INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash,created_at)
      SELECT printf('msg_%032x',i),'thr_team',p.id,'text',json_quote(printf('Example %64d',i)),
        i,'fixture','2024-08-01T09:00:00.000Z' FROM n CROSS JOIN principals p WHERE p.kind='owner';
    UPDATE threads SET message_count=${messages},last_message_seq=${messages} WHERE id='thr_team';
  `);
  write(
    db,
    'insert',
    `INSERT INTO deliveries(recipient_id,message_seq,wake_requested)
    SELECT p.id,m.seq,1 FROM messages m CROSS JOIN principals p WHERE p.kind='agent'`,
  );
  await activity(fixture, 'pending', { pending: messages });
  write(db, 'acknowledge', `UPDATE deliveries SET acked_at='${earlier}'`);
  await activity(fixture, 'all acknowledged', { ack: earlier });

  // Replay the same deliveries as automatic settlements, then vary the last genuine ACK.
  db.exec('UPDATE deliveries SET acked_at=NULL');
  write(db, 'settle', `UPDATE deliveries SET settled=1,acked_at='${closed}'`);
  await activity(fixture, 'all settled');
  db.exec(`UPDATE deliveries SET settled=0,acked_at='${earlier}' WHERE message_seq=1`);
  await activity(fixture, 'older acknowledgment', { ack: earlier });
  db.exec(`UPDATE deliveries SET settled=0,acked_at='${later}' WHERE message_seq=${messages}`);
  await activity(fixture, 'newer acknowledgment', { ack: later });
}

console.log(
  JSON.stringify({
    node: process.version,
    warmup: 3,
    samples: 11,
  }),
);
for (const messages of [100, 5000, 50000]) {
  let cleanup;
  const f = await deliveryFixture(
    {
      after(fn) {
        cleanup = fn;
      },
    },
    { autoStart: false },
  );
  try {
    await run(f, messages);
  } finally {
    await cleanup();
  }
}
