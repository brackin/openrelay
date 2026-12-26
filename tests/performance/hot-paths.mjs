// Benchmark request preparation and native preflight on disposable local fixtures.
// Run from the checkout being measured with node tests/performance/hot-paths.mjs.
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { NativeRuntime } from '../../scripts/listener/native-runtime.mjs';
import { importSource } from '../../scripts/build/source-bundle.mjs';

const median = (samples) => samples.toSorted((a, b) => a - b)[Math.floor(samples.length / 2)];
const { publicOperation, limit, flag, cursor, z } = await importSource(
  "export { publicOperation, limit, flag, cursor } from './src/operations.ts'; export { z } from 'zod/v4';",
);
let transforms = 0;
const op = publicOperation({
  method: 'GET',
  path: '/sample',
  run: (_, input) => ({ body: input }),
  query: z.object({
    limit: limit(100, 50, { once: true }),
    after: cursor('invalid'),
    compact: flag('invalid', false, true),
    order: z.string().transform((value) => {
      transforms++;
      return value.toLowerCase();
    }),
  }),
});
const url = new URL('https://openrelay.example/sample?limit=25&after=12&compact=1&order=DESC');
const context = { url, request: new Request(url) };
const runs = [];
for (let i = 0; i < 10; i++) {
  transforms = 0;
  const start = performance.now();
  for (let j = 0; j < 10000; j++) {
    const { body: input } = await op.execute(context, {});
    assert.equal(input.query.order, 'desc');
    assert.equal(input.query.limit, 25);
  }
  if (i) runs.push(performance.now() - start);
}
console.log(JSON.stringify({ batch: 10000, ms: median(runs), transforms }));

const root = await mkdtemp(join(tmpdir(), 'openrelay-start-bench-'));
const times = [];
let cold = false;
let active = 0,
  peak = 0,
  started = 0;
const peer = {
  child: { pid: 100 },
  listeners: new Set(),
  send() {},
  async close() {},
  async request(method) {
    if (method === 'initialize') return {};
    if (method === 'thread/start') {
      await wait(25);
      return { thread: { id: 'test_thread' } };
    }
    if (method === 'thread/read' || method === 'skills/list') {
      peak = Math.max(peak, ++active);
      await wait(cold ? (method === 'skills/list' ? 40 : 5) : 25);
      active--;
      return method === 'thread/read'
        ? { thread: { turns: [] } }
        : { data: [{ skills: [{ name: 'openrelay', path: join(root, 'SKILL.md') }] }] };
    }
    assert.equal(method, 'turn/start');
    times.push(performance.now() - started);
    assert.equal(active, 0);
    const turn = {
      id: 'turn',
      status: 'completed',
      items: [{ type: 'agentMessage', text: 'sample' }],
    };
    for (const accept of peer.listeners)
      accept({ method: 'turn/completed', params: { threadId: 'test_thread', turn } });
    return { turn };
  },
};
const runtime = new NativeRuntime({
  runner: { argv: ['fixture'], result_protocol: 'codex', cwd: root, timeout_seconds: 10 },
  root,
  identity: { url: 'https://openrelay.example', principal_id: 'agt_fixture' },
  spawnPeer: () => peer,
});
try {
  for (let i = 0; i < 10; i++) {
    started = performance.now();
    const result = await runtime.run({
      message: { id: 'msg_' + i, thread_id: 'thr_one' },
      thread: { id: 'thr_one' },
      checkpoint: { phase: 'queued', save: async () => {} },
    });
    assert.equal(result, 'sample');
  }
  console.log(
    JSON.stringify({ preflightMs: median(times.slice(1)), overlap: peak, turns: times.length }),
  );
  // On a new conversation the host opens a session before history is available.
  cold = true;
  times.length = 0;
  for (let i = 0; i < 9; i++) {
    started = performance.now();
    const thread = { id: 'thr_new_' + i };
    await runtime.run({
      message: { id: 'msg_new_' + i, thread_id: thread.id },
      thread,
      checkpoint: { phase: 'queued', save: async () => {} },
    });
  }
  console.log(JSON.stringify({ newConversationMs: median(times), turns: times.length }));
} finally {
  await runtime.close();
  await rm(root, { recursive: true, force: true });
}
const html = await readFile('public/index.html', 'utf8');
const paths = [...html.matchAll(/(?:href|src)="(\/assets\/[^"]+)"/g)].map((match) => match[1]);
const sizes = { js: 0, css: 0, gzip: 0 };
for (const path of paths) {
  const bytes = await readFile('public' + path);
  sizes[path.split('.').at(-1)] += bytes.length;
  sizes.gzip += (await readFile('public' + path + '.gz')).length;
}
console.log(JSON.stringify({ files: paths.length, ...sizes }));
