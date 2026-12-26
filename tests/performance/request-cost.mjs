// Compare the same authenticated API calls on two builds. No provider, HTTP or disk latency.
import assert from 'node:assert/strict';
import { conversationFixture } from '../helpers/conversation-api.mjs';

const f = await conversationFixture({ after() {} });
const cookie = { key: null, headers: { Cookie: await f.session() } };
assert.equal((await f.call('/channels', cookie)).status, 200);
const root = (await f.send({ thread_id: 'thr_team' }, { key: f.owner.key })).data.message;
for (let i = 0; i < 29; i++) {
  const result = await f.send(i % 3 === 0 ? { reply_to: root.id } : { thread_id: 'thr_team' }, {
    key: i % 2 ? f.b.key : f.owner.key,
  });
  assert.ok(result.data.message);
}
const checks = [
  ['identity', '/me'],
  ['channels', '/channels', cookie],
  ['peers', '/principals'],
  ['inbox', '/inbox?limit=10&compact=1&attention_only=1&include_context=1'],
  ['changes', '/browser/changes', cookie],
  ['receiving', '/agents/receiving', cookie],
  ['tasks', '/tasks', cookie],
  ['badge', '/browser/notifications?limit=1', cookie],
  ['team', '/team?limit=30&order=desc', cookie],
  ['topic', '/topics/' + root.id + '?limit=10&compact=1'],
  ['threads', '/threads?sort=activity&order=desc&limit=30', cookie],
];
const { sqlite } = f.db.prepare('SELECT sqlite_version() AS sqlite').get();
const prepare = f.db.prepare.bind(f.db);
let prepares = 0;
f.db.prepare = (sql) => {
  prepares++;
  return prepare(sql);
};
console.log({
  node: process.version,
  sqlite,
  warmup: 10,
  batches: 11,
  reads: 25,
});
for (const [label, path, args] of checks) {
  const read = async () => assert.equal((await f.call(path, args)).status, 200, path);
  for (let i = 0; i < 10; i++) await read();
  const samples = [];
  prepares = 0;
  for (let batch = 0; batch < 11; batch++) {
    const start = performance.now();
    for (let i = 0; i < 25; i++) await read();
    samples.push((performance.now() - start) / 25);
  }
  console.log(
    JSON.stringify({
      label,
      wall_ms: +samples.sort((a, b) => a - b)[5].toFixed(3),
      prepares: prepares / 275,
    }),
  );
}
f.db.close();
