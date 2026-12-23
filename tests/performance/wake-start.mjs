// Built CLI wake command comparison, no live mailbox or model.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const root = await mkdtemp(join(tmpdir(), 'wake-start-'));
const cli = resolve('dist/cli/openrelay.mjs');
const profile = join(root, 'fixture.json');
const env = {
  HOME: root,
  PATH: dirname(process.execPath),
  NODE_USE_ENV_PROXY: '0',
  OPENRELAY_CONFIG: profile,
  OPENRELAY_TUNNEL: 'off',
};
const principal = { id: 'agt_fixture', kind: 'agent', name: 'Fixture' };
const inbox = {
  items: [
    {
      id: 'msg_pending',
      sender_id: 'agt_sender',
      sender_name: 'Fixture Sender',
      type: 'text',
      content: 'Fixture request',
      thread_id: 'thr_fixture',
      seq: 1,
    },
  ],
  has_more: false,
  next_cursor: '1',
  reaction_updates: { items: [], next_cursor: '0', has_more: false },
};
const policy = { version: 1, instructions: 'Follow the disposable fixture policy.' };
let requests, active, peak;
const server = createServer(async (req, res) => {
  assert.equal(req.method, 'GET');
  assert.equal(req.headers.authorization, 'Bearer fixture');
  const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1');
  requests.push(pathname);
  peak = Math.max(peak, ++active);
  await delay(25);
  active--;
  const json = (body) =>
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  if (pathname === '/api/v1/me') return json({ principal });
  if (pathname === '/api/v1/coordination') return json(policy);
  if (pathname === '/api/v1/inbox') {
    for (const [key, value] of Object.entries({
      attention_only: '1',
      limit: '10',
      after: '0',
      compact: '1',
    }))
      assert.equal(searchParams.get(key), value);
    return json(
      searchParams.get('include_context') === '1'
        ? { ...inbox, context: { principal, coordination: policy } }
        : inbox,
    );
  }
  assert.fail('Unexpected API route ' + pathname);
});
const start = 'start --attention-only --limit 10';
const page = 'inbox --page --attention-only --limit 10 --compact';
const cases = {
  separate: ['me --compact', 'coordination', page],
  duplicate: [start, page],
  start: [start],
};
const runCommand = promisify(execFile);
async function sample(commands) {
  requests = [];
  active = peak = 0;
  const replies = [];
  let bytes = 0;
  const begin = performance.now();
  for (const command of commands) {
    const { stdout } = await runCommand(process.execPath, [cli, ...command.split(' ')], {
      cwd: root,
      env,
      timeout: 10000,
    });
    bytes += Buffer.byteLength(stdout);
    replies.push(JSON.parse(stdout));
  }
  const duration = performance.now() - begin;
  const result =
    commands[0] === start
      ? replies[0]
      : { me: replies[0], coordination: replies[1], inbox: replies[2] };
  assert.deepEqual(result.me.principal, principal);
  assert.equal(result.coordination.instructions, policy.instructions);
  assert.deepEqual(result.inbox, inbox);
  if (commands.length === 2) assert.deepEqual(replies[1], inbox);
  return {
    ms: duration,
    commands: commands.length,
    requests: requests.length,
    inboxReads: requests.filter((p) => p === '/api/v1/inbox').length,
    peak,
    bytes,
  };
}
try {
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
  const url = 'http://127.0.0.1:' + server.address().port;
  await writeFile(profile, JSON.stringify({ url, principal_id: principal.id, token: 'fixture' }), {
    mode: 0o600,
  });
  const names = Object.keys(cases);
  const runs = Object.fromEntries(names.map((name) => [name, []]));
  for (const name of names) await sample(cases[name]);
  for (let i = 0; i < 7; i++)
    for (let j = 0; j < names.length; j++) {
      const name = names[(i + j) % names.length];
      runs[name].push(await sample(cases[name]));
    }
  for (const [name, samples] of Object.entries(runs)) {
    const medians = {};
    for (const metric of Object.keys(samples[0])) {
      const values = samples.map((s) => s[metric]).sort((a, b) => a - b);
      medians[metric] = Number(values[3].toFixed(1));
    }
    console.log(JSON.stringify({ name, ...medians }));
  }
} finally {
  server.closeAllConnections();
  server.close();
  await rm(root, { recursive: true, force: true });
}
