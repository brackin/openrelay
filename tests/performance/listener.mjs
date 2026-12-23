// Run with Node 24 from a built checkout, or pass built checkout paths to compare.
// A disposable Relay and a fake Hermes gateway share one loopback server.
// No model, subscription, installed CLI, real profile, or network service is required.
import { existsSync } from 'node:fs';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const targets = [];
for (const path of process.argv.length > 2 ? process.argv.slice(2) : ['.']) {
  const checkout = resolve(path);
  const fromCheckout = (file) => import(pathToFileURL(join(checkout, file)));
  const { runListener } = await fromCheckout('deploy/hermes/receiver.mjs');
  const listener = 'scripts/listener/automation.mjs';
  const { automation } = await fromCheckout(
    existsSync(join(checkout, listener)) ? listener : 'scripts/automation.mjs',
  );
  const cli = join(checkout, 'dist/cli/openrelay.mjs');
  targets.push({ path, checkout, cli, runListener, automation });
}
const root = await mkdtemp(join(tmpdir(), 'openrelay-listener-bench-'));
const profile = join(root, 'profile.json');
const state = profile + '.automation';
const gateway = join(root, 'gateway.json');
const key = join(root, 'fixture-key');
const recorder = join(root, 'child.mjs');
const log = join(root, 'children');
const env = {
  HOME: root,
  PATH: dirname(process.execPath),
  OPENRELAY_CONFIG: profile,
  NODE_USE_ENV_PROXY: '0',
  OPENRELAY_TUNNEL: 'off',
  NODE_OPTIONS: '--import=' + pathToFileURL(recorder),
};

let run;
const server = createServer(async (req, res) => {
  const json = (data) =>
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));
  const route = req.url;
  if (route.startsWith('/v1/')) run.gateway++;
  if (route === '/v1/runs') {
    let body = '';
    for await (const chunk of req) body += chunk;
    assert.match(JSON.parse(body).input, /^This is your authorized recurring Relay check\./);
    run.turn = performance.now();
    return json({ run_id: 'fixture' });
  }
  if (route === '/v1/runs/fixture/events') {
    await delay(80);
    run.reply = performance.now();
    return res
      .writeHead(200, { 'content-type': 'text/event-stream' })
      .end('data: {"event":"run.completed"}\n\n');
  }
  if (route === '/v1/runs/fixture') return json({ status: 'completed', output: 'Fixture reply' });
  assert.equal(req.headers.authorization, 'Bearer fixture-only');
  run.openrelay++;
  const receipt = route.split('?')[0].endsWith('/receipts');
  if (receipt) run.peak = Math.max(run.peak, ++run.active);
  await delay(25);
  if (route === '/api/v1/probe?attention_only=1')
    return json({ agent: { id: 'agt_fixture' }, pending: !run.reply, membership_cursor: '0' });
  if (route === '/api/v1/inbox?after=0&limit=100&attention_only=1')
    return json({
      items: Array.from({ length: run.n }, (_, i) => ({ id: 'msg_' + i, thread_id: 'thr_team' })),
      next_cursor: '0',
      has_more: false,
    });
  if (receipt) {
    run.active--;
    const recipients = [{ recipient_id: 'agt_fixture', acked_at: '2026-01-01T00:00:00Z' }];
    if (route.startsWith('/api/v1/threads/thr_team/receipts?message_ids=')) {
      const items = Array.from({ length: run.n }, (_, i) => ({
        message_id: 'msg_' + i,
        recipients,
      }));
      assert.equal(route.split('=')[1], items.map((row) => row.message_id).join(','));
      return json({ items });
    }
    return json({ recipients });
  }
  assert.fail('Unexpected request: ' + route);
});

async function sample({ checkout, cli, runListener, automation }, n, mode) {
  await write(join(state, 'runner.json'), {
    argv: [process.execPath, join(checkout, 'deploy/hermes/run-hermes.mjs'), gateway],
    cwd: root,
    timeout_seconds: 10,
  });
  await writeFile(log, '');
  run = { n, peak: 0, active: 0, openrelay: 0, gateway: 0 };
  const start = performance.now();
  const result =
    mode === 'cold'
      ? await runListener(
          {
            cli_argv: [process.execPath, cli, 'listen', 'run'],
            openrelay_profile: profile,
            cwd: root,
          },
          { env },
        )
      : await automation('listen', ['run'], { cli, env });
  const end = performance.now();
  assert.equal(result.success, true);
  assert.equal(result.acknowledged, n);
  assert.equal(result.pending_after, false);
  const children = (await readFile(log, 'utf8')).length;
  return {
    beforeTurn: run.turn - start,
    model: run.reply - run.turn,
    afterReply: end - run.reply,
    total: end - start,
    children,
    openrelay: run.openrelay,
    gateway: run.gateway,
    maxReceipts: run.peak,
  };
}

const write = (path, value) => writeFile(path, JSON.stringify(value), { mode: 0o600 });
try {
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
  const url = 'http://127.0.0.1:' + server.address().port;
  await mkdir(state);
  await writeFile(
    recorder,
    `import {appendFileSync} from 'node:fs'; appendFileSync(${JSON.stringify(log)}, '1');`,
  );
  await write(profile, { url, principal_id: 'agt_fixture', token: 'fixture-only' });
  await write(join(state, 'listener.json'), {
    runner_file: join(state, 'runner.json'),
    every_seconds: 1800,
    system: false,
  });
  await writeFile(key, 'x'.repeat(32), { mode: 0o600 });
  await write(gateway, {
    executable: join(root, 'unused'),
    cwd: root,
    api: { url, key_file: key },
  });
  for (const n of [1, 20])
    for (const mode of ['cold', 'warm']) {
      const measurements = new Map(targets.map((target) => [target, []]));
      // Warm up once. Rotate the order across trials to spread out host load.
      for (const target of targets) await sample(target, n, mode);
      for (let i = 0; i < 5; i++)
        for (let j = 0; j < targets.length; j++) {
          const target = targets[(i + j) % targets.length];
          measurements.get(target).push(await sample(target, n, mode));
        }
      for (const [{ path }, runs] of measurements) {
        const medians = {};
        for (const metric of Object.keys(runs[0])) {
          const ordered = runs.map((row) => row[metric]).sort((a, b) => a - b);
          medians[metric] = Number(ordered[2].toFixed(1));
        }
        console.log(JSON.stringify({ path, n, mode, ...medians }));
      }
    }
} finally {
  server.closeAllConnections();
  server.close();
  await rm(root, { recursive: true, force: true });
}
