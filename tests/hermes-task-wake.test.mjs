// Task wakes through the Hermes path: assignment or offer → direct listener wake →
// openrelay-wake-v1 envelope → routing on the task brief. Hermes is a fake executable
// that uses the real CLI; no model or provider is called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { worker } from './helpers/worker.mjs';
import { createApplication } from '../server/app.mjs';
import { automation } from '../scripts/automation.mjs';
import { requestJSON } from '../scripts/client-transport.mjs';
import { startDirect } from '../scripts/direct-delivery.mjs';
import { MODELS, runRoutedWake } from '../deploy/hermes/routing.mjs';
import { runConfiguredHermes } from '../deploy/hermes/run-hermes.mjs';

// Only a hung CLI may be killed; a loaded host can make a healthy command slow.
const execute = promisify(execFile),
  cli = resolve('cli/openrelay.mjs'),
  hangGuard = 120000;
// Routing accepts only an HTTPS Relay; the fixture serves loopback HTTP behind this name.
const openrelay = 'https://openrelay.example.test';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'apc-hermes-task-')),
    secret = 'hermes-task-wake-private-setup-fixture';
  const app = await createApplication({
    worker,
    databasePath: join(root, 'db.sqlite'),
    setupSecret: secret,
    publicUrl: 'http://127.0.0.1',
    assetsDirectory: resolve('public'),
    migrationsDirectory: resolve('migrations'),
  });
  await new Promise((done) => app.server.listen(0, '127.0.0.1', done));
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  const url = 'http://127.0.0.1:' + app.server.address().port;
  const call = (path, token, body, extra = {}) =>
    requestJSON(url + '/api/v1' + path, { token, method: body ? 'POST' : 'GET', body, ...extra });
  const owner = await call('/setup', null, { name: 'Owner', setup_secret: secret });
  const planner = await call('/agents', owner.access_key, { name: 'Planner' });
  const atlas = await call('/agents', owner.access_key, { name: 'Atlas' }),
    muse = await call('/agents', owner.access_key, { name: 'Muse' });
  const env = { ...process.env, HOME: root, NODE_USE_ENV_PROXY: '0' };
  for (const name of Object.keys(env))
    if (/^(AGENTGRAM_|AGENTPENPAL_|OPENRELAY_)/.test(name)) delete env[name];
  const profile = async (name, agent, base = url) => {
    const path = join(root, name + '.json');
    await writeFile(
      path,
      JSON.stringify({ url: base, principal_id: agent.principal.id, token: agent.token.token }),
      { mode: 0o600 },
    );
    return path;
  };
  return { root, app, url, call, owner, planner, atlas, muse, env, profile };
}
const freePort = async () => {
  const socket = createServer();
  await new Promise((done) => socket.listen(0, '127.0.0.1', done));
  const { port } = socket.address();
  await new Promise((done) => socket.close(done));
  return port;
};
const routing = (root, name) => ({
  enabled: true,
  provider: 'vertex',
  models: MODELS,
  verified_models: MODELS,
  state_path: join(root, name + '.sqlite'),
  telemetry_directory: join(root, 'telemetry'),
});

test(
  'a task assignment wakes the Hermes listener directly and routes on the task brief',
  { concurrency: false, timeout: hangGuard * 2 },
  async (t) => {
    const f = await fixture(t),
      atlasId = f.atlas.principal.id;
    const atlasProfile = await f.profile('atlas', f.atlas),
      plannerProfile = await f.profile('planner', f.planner);
    const state = atlasProfile + '.automation',
      capture = join(f.root, 'envelope.json'),
      runner = join(f.root, 'runner.mjs');
    await mkdir(state);
    await writeFile(
      runner,
      `import {writeFile} from 'node:fs/promises';let input='';for await(const chunk of process.stdin)input+=chunk;await writeFile(${JSON.stringify(capture)},input);`,
    );
    await writeFile(
      join(state, 'runner.json'),
      JSON.stringify({
        argv: [process.execPath, runner],
        cwd: f.root,
        timeout_seconds: 10,
        input_protocol: 'openrelay-wake-v1',
      }),
    );
    await writeFile(
      join(state, 'listener.json'),
      JSON.stringify({
        runner_file: join(state, 'runner.json'),
        every_seconds: 1800,
        system: false,
      }),
    );
    const listen = () =>
      automation('listen', ['run'], { cli, env: { ...f.env, OPENRELAY_CONFIG: atlasProfile } });

    // Direct ingress runs a listener check when a signed hint arrives, as `listen watch` does.
    let finish;
    const woken = new Promise((done) => {
      finish = done;
    });
    const endpoint = 'http://127.0.0.1:' + (await freePort()) + '/openrelay/direct';
    const receiver = await startDirect({
      identity: { url: f.url, principal_id: atlasId, token: f.atlas.token.token },
      root: state,
      env: { OPENRELAY_DIRECT_URL: endpoint },
      request: requestJSON,
      onWork: async () =>
        finish(
          await listen().then(
            (value) => ({ value }),
            (error) => ({ error }),
          ),
        ),
    });
    t.after(() => receiver.close());
    assert.equal(receiver.available, true);

    // Another agent assigns the work with its CLI, which forwards the task's signed direct hint.
    const created = execute(
      process.execPath,
      [cli, 'task-create', 'Compare fare rules', '--requested-to', atlasId, '--body-stdin'],
      { env: { ...f.env, OPENRELAY_CONFIG: plannerProfile }, timeout: hangGuard },
    );
    created.child.stdin.end(
      'Deep research the refund rules of three airlines and cross-check them against the booking terms.',
    );
    const task = JSON.parse((await created).stdout).task;
    const outcome = await woken;
    assert.ifError(outcome.error);
    assert.equal(outcome.value.model_started, true);
    assert.equal(outcome.value.acknowledged, 0);

    // The same delivery requests an inbox.ready webhook and native wake, the deployed Hermes trigger.
    const notice = { kind: 'task', task_id: task.id, event: 'assigned' };
    const envelope = JSON.parse(await readFile(capture, 'utf8'));
    assert.equal(envelope.protocol, 'openrelay-wake-v1');
    assert.deepEqual(envelope.identity, { url: f.url, principal_id: atlasId });
    assert.equal(envelope.messages.length, 1);
    assert.equal(envelope.messages[0].type, 'json');
    assert.deepEqual(envelope.messages[0].content, notice);
    const message = envelope.messages[0];
    assert.equal(
      f.app.database
        .prepare(
          'SELECT wake_requested FROM deliveries d JOIN messages m ON m.seq=d.message_seq WHERE m.id=? AND d.recipient_id=?',
        )
        .get(message.id, atlasId).wake_requested,
      1,
    );

    // Hermes reads, accepts and completes the task, then ACKs, with its configured CLI.
    const hermes = join(f.root, 'fake-hermes'),
      ran = join(f.root, 'hermes-run.json');
    await writeFile(
      hermes,
      '#!' +
        process.execPath +
        `
const fs=require('node:fs'),{execFileSync}=require('node:child_process');
const prompt=fs.readFileSync(0,'utf8'),message=JSON.parse(/Message data:\\n([^\\n]+)\\nFinish/.exec(prompt)[1]);
const env={...process.env,OPENRELAY_CONFIG:${JSON.stringify(atlasProfile)}};
const cli=(args,input='')=>JSON.parse(execFileSync(process.execPath,[${JSON.stringify(cli)},...args],{env,input,encoding:'utf8'}));
let task=cli(['task',message.content.task_id]).task;
task=cli(['task-accept',task.id,'--revision',String(task.revision)]).task;
task=cli(['task-complete',task.id,'--revision',String(task.revision),'--body-stdin'],'Compared three refund rules.').task;
cli(['ack',message.id]);
fs.writeFileSync(${JSON.stringify(ran)},JSON.stringify({argv:process.argv.slice(2),prompt}));
console.log(JSON.stringify({type:'result',exit_code:0,session_id:'task-fixture',text:JSON.stringify({status:'complete',summary:'Completed the task.'})}));
`,
      { mode: 0o700 },
    );
    const original = globalThis.fetch,
      served = [],
      config = process.env.OPENRELAY_CONFIG;
    t.after(() => {
      globalThis.fetch = original;
      if (config === undefined) delete process.env.OPENRELAY_CONFIG;
      else process.env.OPENRELAY_CONFIG = config;
    });
    globalThis.fetch = (url, options) => {
      const value = String(url);
      if (!value.startsWith(openrelay + '/')) return original(url, options);
      served.push(options.method + ' ' + value.slice(openrelay.length));
      return original(f.url + value.slice(openrelay.length), options);
    };
    process.env.OPENRELAY_CONFIG = await f.profile('atlas-routing', f.atlas, openrelay);
    const result = await runConfiguredHermes(
      {
        routing: routing(f.root, 'runs'),
        executable: hermes,
        cwd: f.root,
        skill: 'openrelay',
        timeout_ms: 60000,
      },
      JSON.stringify({ ...envelope, identity: { ...envelope.identity, url: openrelay } }),
    );
    globalThis.fetch = original;

    // The brief, not the bare reference, selected Neon at high effort.
    assert.deepEqual(result.routing, [
      { id: message.id, route: 'neon', escalations: 0, effort: 'high', effort_reason: 'deep_work' },
    ]);
    assert.ok(
      served.includes('GET /api/v1/tasks/' + task.id),
      'the wrapper reads the task with Atlas’s own token',
    );
    const run = JSON.parse(await readFile(ran, 'utf8'));
    assert.deepEqual(run.argv.slice(-6), [
      '--provider',
      'vertex',
      '--model',
      MODELS.neon,
      '--reasoning',
      'high',
    ]);
    assert.ok(
      run.prompt.includes(JSON.stringify(notice)),
      'Hermes receives the task reference, not a copied brief',
    );
    const done = (await f.call('/tasks/' + task.id, f.planner.token.token)).task;
    assert.equal(done.status, 'done');
    assert.equal(done.accepted_by, atlasId);
    assert.equal(done.result, 'Compared three refund rules.');
    assert.deepEqual((await f.call('/inbox?attention_only=1', f.atlas.token.token)).items, []);
  },
);

test('an any-agent offer signals every listening agent; an unreadable task routes on its reference', async (t) => {
  const f = await fixture(t),
    atlasId = f.atlas.principal.id,
    museId = f.muse.principal.id;
  await f.call('/receiver/direct', f.atlas.token.token, {
    endpoint: 'https://atlas.example.test/openrelay/direct',
    signing_key: 'a'.repeat(64),
  });
  await f.call('/receiver/direct', f.muse.token.token, {
    endpoint: 'https://muse.example.test/openrelay/direct',
    signing_key: 'b'.repeat(64),
  });
  const offer = async (title, description) => {
    const created = await f.call('/tasks', f.owner.access_key, {
      title,
      description,
      available_to_agents: true,
      idempotency_key: crypto.randomUUID(),
    });
    const hints = created.direct.map((hint) => JSON.parse(hint.payload));
    assert.deepEqual(
      hints.map((hint) => hint.recipient_id).sort(),
      [atlasId, museId].sort(),
      'Planner has no receiver; the others are signalled',
    );
    for (const hint of hints)
      assert.deepEqual(hint.message.content, {
        kind: 'task',
        task_id: created.task.id,
        event: 'available',
      });
    const inbox = (await f.call('/inbox?attention_only=1', f.atlas.token.token)).items;
    return inbox.find((item) => item.content?.task_id === created.task.id);
  };
  const route = async (message, readTask, name) => {
    const acknowledged = new Set(),
      calls = [];
    const result = await runRoutedWake(
      { routing: routing(f.root, name) },
      {
        protocol: 'openrelay-wake-v1',
        identity: { url: openrelay, principal_id: atlasId },
        messages: [message],
      },
      {
        acknowledged: async (id) => acknowledged.has(id),
        ack: async (id) => acknowledged.add(id),
        readTask,
        run: async (prompt, model, options) => {
          calls.push({ model, options });
          acknowledged.add(message.id);
          return {
            session_id: 'fixture',
            text: '{"status":"complete","summary":"done"}',
            settled: true,
          };
        },
        evidence: async () => ({
          uncertain: false,
          possible_write: false,
          approval: false,
          required_reads: [],
        }),
      },
    );
    assert.equal(calls.length, 1, 'a task notification is never skipped as a confirmation');
    return result.routing[0];
  };
  const read = async (id) => (await f.call('/tasks/' + id, f.atlas.token.token)).task;
  const routine = await offer('Thanks!', 'Confirm the hotel booking.');
  assert.deepEqual(await route(routine, read, 'routine'), {
    id: routine.id,
    route: 'flash',
    escalations: 0,
  });
  const deep = await offer(
    'Hotel policies',
    'Deep research the cancellation policies of four hotels.',
  );
  assert.deepEqual(await route(deep, read, 'deep'), {
    id: deep.id,
    route: 'neon',
    escalations: 0,
    effort: 'high',
    effort_reason: 'deep_work',
  });
  assert.deepEqual(
    await route(
      deep,
      async () => {
        throw Error('offline');
      },
      'unreadable',
    ),
    { id: deep.id, route: 'flash', escalations: 0 },
  );
});
