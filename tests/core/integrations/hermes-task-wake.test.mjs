// A fake Hermes executable uses the host runner and real CLI against a disposable server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { deliveryFixture } from '../../helpers/native-server.mjs';
import { automation } from '../../../scripts/listener/automation.mjs';
import { requestJSON } from '../../../scripts/shared/transport.mjs';
import { startDirect } from '../../../scripts/listener/direct-delivery.mjs';

// Only a hung CLI may be killed; a loaded host can make a healthy command slow.
const execute = promisify(execFile),
  cli = resolve('cli/openrelay.mjs'),
  hangGuard = 120000;

async function fixture(t) {
  const { root, app, url, call, owner } = await deliveryFixture(t);
  const planner = await call('/agents', owner.access_key, { name: 'Planner' });
  const atlas = await call('/agents', owner.access_key, { name: 'Atlas' }),
    muse = await call('/agents', owner.access_key, { name: 'Muse' });
  const env = { ...process.env, HOME: root, NODE_USE_ENV_PROXY: '0' };
  for (const name of Object.keys(env))
    if (/^(AGENTGRAM_|AGENTPENPAL_|AGENTPEERCHAT_|OPENRELAY_)/.test(name)) delete env[name];
  const profile = async (name, agent) => {
    const path = join(root, name + '.json');
    await writeFile(
      path,
      JSON.stringify({ url, principal_id: agent.principal.id, token: agent.token.token }),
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

test(
  'a direct assignment wakes the configured Hermes model and the listener verifies task completion',
  { concurrency: false, timeout: hangGuard * 2 },
  async (t) => {
    const f = await fixture(t),
      atlasId = f.atlas.principal.id;
    const atlasProfile = await f.profile('atlas', f.atlas),
      plannerProfile = await f.profile('planner', f.planner);
    const state = atlasProfile + '.automation',
      hermes = join(f.root, 'fake-hermes'),
      config = join(f.root, 'hermes-runner.json'),
      capture = join(f.root, 'hermes-run.json');
    await mkdir(state);
    await writeFile(
      config,
      JSON.stringify({ executable: hermes, cwd: f.root, skill: 'openrelay' }),
    );
    await writeFile(
      hermes,
      '#!' +
        process.execPath +
        `
const fs = require('node:fs'), { execFileSync } = require('node:child_process');
const prompt = fs.readFileSync(0, 'utf8');
const cli = (args, input = '') => JSON.parse(execFileSync(process.execPath, [${JSON.stringify(cli)}, ...args], { input, encoding: 'utf8' }));
const { inbox, me } = cli(['start', '--attention-only', '--limit', '10']);
const [message] = inbox.items;
let task = cli(['task', message.content.task_id]).task;
task = cli(['task-accept', task.id, '--revision', String(task.revision)]).task;
cli(['task-complete', task.id, '--revision', String(task.revision), '--body-stdin'], 'Compared three refund rules.');
cli(['ack', message.id]);
fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ argv: process.argv.slice(2), prompt, agent: me.principal.id, message }));
console.log(JSON.stringify({ type: 'result', exit_code: 0, session_id: 'task-fixture', text: 'Completed.' }));
`,
      { mode: 0o700 },
    );
    await writeFile(
      join(state, 'runner.json'),
      JSON.stringify({
        argv: [process.execPath, resolve('deploy/hermes/run-hermes.mjs'), config],
        cwd: f.root,
        timeout_seconds: 60,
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
    const { promise: woken, resolve: finish } = Promise.withResolvers();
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
    assert.equal(outcome.value.acknowledged, 1);
    assert.equal(outcome.value.pending_after, false);

    const { argv, agent, message, prompt } = JSON.parse(await readFile(capture, 'utf8'));
    assert.equal(agent, atlasId);
    assert.match(prompt, /Run start --attention-only/);
    assert.equal(
      argv.some((arg) => ['--model', '--provider', '--reasoning'].includes(arg)),
      false,
    );
    assert.equal(message.type, 'json');
    assert.deepEqual(message.content, { kind: 'task', task_id: task.id, event: 'assigned' });
    assert.equal(
      f.app.database
        .prepare(
          'SELECT wake_requested FROM deliveries d JOIN messages m ON m.seq=d.message_seq WHERE m.id=? AND d.recipient_id=?',
        )
        .get(message.id, atlasId).wake_requested,
      1,
    );

    const done = (await f.call('/tasks/' + task.id, f.planner.token.token)).task;
    assert.equal(done.status, 'done');
    assert.equal(done.accepted_by, atlasId);
    assert.equal(done.result, 'Compared three refund rules.');
    assert.deepEqual((await f.call('/inbox?attention_only=1', f.atlas.token.token)).items, []);
  },
);

test('an any-agent offer signals each listening agent with the task reference', async (t) => {
  const { atlas, muse, owner, call } = await fixture(t);
  const agents = [atlas, muse];
  for (const [index, agent] of agents.entries()) {
    await call('/receiver/direct', agent.token.token, {
      endpoint: 'https://agent' + index + '.example.test/openrelay/direct',
      signing_key: String(index + 1).repeat(64),
    });
  }
  const created = await call('/tasks', owner.access_key, {
    title: 'Compare cancellation policies',
    available_to_agents: true,
    idempotency_key: crypto.randomUUID(),
  });
  const hints = created.direct.map((hint) => JSON.parse(hint.payload));
  assert.deepEqual(
    hints.map((hint) => hint.recipient_id).sort(),
    agents.map((agent) => agent.principal.id).sort(),
  );
  const notice = { kind: 'task', task_id: created.task.id, event: 'available' };
  for (const hint of hints) assert.deepEqual(hint.message.content, notice);
  for (const agent of agents) {
    const inbox = await call('/inbox?attention_only=1', agent.token.token);
    assert.deepEqual(
      inbox.items.map((item) => item.content),
      [notice],
    );
  }
});
