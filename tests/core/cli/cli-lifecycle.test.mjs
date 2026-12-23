import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const token = 'agt_lifecycle_fixture_private_key';
const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
// The source launcher, the packaged launcher beside its bundled client.mjs, and the client itself.
const launchers = {
  source: 'cli/openrelay.mjs',
  package: 'dist/cli/openrelay.mjs',
};
const client = 'scripts/agent.mjs';
/**
 * Runs one CLI command against a fetch stub preloaded into every Node process it starts. The stub
 * records the PID that made the request and the request, then answers by OPENRELAY_TEST_RESPONSE.
 */
async function command(t, mode, { entry = launchers.source, args = ['me'], input = '' } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'openrelay-cli-lifecycle-'));
  const preload = join(directory, 'fetch.mjs'),
    pidPath = join(directory, 'client.pid'),
    requestPath = join(directory, 'request.json');
  await writeFile(
    preload,
    `
import {writeFileSync} from 'node:fs';
globalThis.fetch=async(url,options={})=>{
 writeFileSync(process.env.OPENRELAY_TEST_PID,String(process.pid));
 writeFileSync(process.env.OPENRELAY_TEST_REQUEST,JSON.stringify({method:options.method,body:options.body??null}));
 if(process.env.OPENRELAY_TEST_RESPONSE==='wait'){
  setInterval(()=>{},1000);
  return new Promise(()=>{});
 }
 if(process.env.OPENRELAY_TEST_RESPONSE==='reject'){
  Promise.reject(new Error('Fixture unhandled rejection'));
  return new Promise(()=>{});
 }
 return process.env.OPENRELAY_TEST_RESPONSE==='error'
  ?Response.json({error:{message:'Fixture access denied'}},{status:403})
  :Response.json({principal:{id:'agt_fixture',kind:'agent',name:'Fixture'}});
};
`,
  );
  const env = {
    ...process.env,
    NODE_USE_ENV_PROXY: '0',
    NODE_OPTIONS: '--import=' + pathToFileURL(preload).href,
    OPENRELAY_TEST_PID: pidPath,
    OPENRELAY_TEST_REQUEST: requestPath,
    OPENRELAY_TEST_RESPONSE: mode,
  };
  for (const key of Object.keys(env))
    if (/^AGENT(PEERCHAT|GRAM|PENPAL)_/.test(key)) delete env[key];
  env.OPENRELAY_TOKEN = token;
  env.OPENRELAY_URL = 'https://fixture.invalid';
  if (args[0] === 'join') {
    env.HOME = directory;
    env.OPENRELAY_CONFIG = join(directory, 'config.json');
  }
  const child = spawn(process.execPath, [resolve(entry), ...args], { env });
  let stdout = '',
    stderr = '',
    clientPid;
  child.stdout.on('data', (data) => (stdout += data));
  child.stderr.on('data', (data) => (stderr += data));
  child.stdin.end(input);
  const exited = new Promise((done, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => done({ code, signal }));
  });
  const closed = new Promise((done) => child.once('close', done));
  t.after(async () => {
    if (clientPid)
      try {
        process.kill(clientPid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
    assert.ok(!(stdout + stderr).includes(token), 'The credential must stay out of output');
    await rm(directory, { recursive: true, force: true });
  });
  return {
    child,
    exited,
    closed,
    output: () => ({ stdout, stderr }),
    /** How the command ended and everything it wrote. */
    async result() {
      const { code, signal } = await exited;
      await closed;
      return { code, signal, stdout, stderr };
    },
    /** The PID that made the last request, and that request's method and body. */
    async request() {
      return {
        pid: Number(await readFile(pidPath, 'utf8')),
        ...JSON.parse(await readFile(requestPath, 'utf8')),
      };
    },
    async ready() {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        clientPid = await readFile(pidPath, 'utf8').then(Number, (error) => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
        if (clientPid) return clientPid;
        await pause(10);
      }
      throw Error('The fixture command did not reach its request');
    },
  };
}

for (const [layout, entry] of Object.entries(launchers))
  for (const signal of ['SIGINT', 'SIGTERM'])
    test(
      `${layout} CLI stops on ${signal} to its PID with that signal, leaving no command running`,
      { timeout: 10000, skip: process.platform === 'win32' },
      async (t) => {
        const run = await command(t, 'wait', { entry }),
          pid = await run.ready();
        // The client runs in the launcher's own process, so the host's PID is the command's.
        assert.equal(pid, run.child.pid);
        assert.equal(run.child.kill(signal), true);
        const result = await run.exited;
        assert.equal(result.code, null);
        assert.equal(result.signal, signal);
        assert.throws(
          () => process.kill(pid, 0),
          { code: 'ESRCH' },
          'Cancellation must not leave the command running',
        );
        await run.closed;
        assert.deepEqual(run.output(), { stdout: '', stderr: '' });
      },
    );

for (const [layout, entry] of Object.entries(launchers))
  test(
    `${layout} CLI resolves an invitation in the launcher PID and cancels cleanly`,
    { timeout: 10000, skip: process.platform === 'win32' },
    async (t) => {
      const args = ['join', '--invite', 'https://fixture.invalid/#agent-invite=fixture'];
      const run = await command(t, 'wait', { entry, args });
      assert.equal(await run.ready(), run.child.pid);
      assert.deepEqual(JSON.parse((await run.request()).body), { code: 'fixture' });
      assert.equal(run.child.kill('SIGTERM'), true);
      assert.deepEqual(await run.result(), {
        code: null,
        signal: 'SIGTERM',
        stdout: '',
        stderr: '',
      });
    },
  );

for (const mode of ['success', 'error'])
  test(
    'CLI preserves normal ' + mode + ' output and exit status',
    { timeout: 10000 },
    async (t) => {
      const run = await command(t, mode),
        result = await run.exited;
      await run.closed;
      assert.equal(result.signal, null);
      assert.equal(result.code, mode === 'success' ? 0 : 1);
      const { stdout, stderr } = run.output();
      if (mode === 'success') {
        assert.equal(JSON.parse(stdout).principal.id, 'agt_fixture');
        assert.equal(stderr, '');
      } else {
        assert.equal(stdout, '');
        assert.equal(stderr.trim(), '403: Fixture access denied');
      }
    },
  );

// When the launcher ran the client as a child, it passed through exactly what the client printed
// and its exit status. Running in one process, each launcher must still match the client byte for
// byte: results, request errors (plain and compact), usage errors and unknown commands.
const outcomes = [
  ['success', ['me']],
  ['success', ['me', '--compact']],
  ['error', ['me']],
  ['error', ['inbox', '--page', '--limit', '10', '--compact']],
  ['success', ['me', 'extra']],
  ['success', ['inbox', '--page', '--limit', '0']],
  ['success', ['task', 'bad id!', '--compact']],
  ['success', ['not-a-command']],
  ['success', ['ack', '42']],
];
for (const [layout, entry] of Object.entries(launchers))
  test(
    `${layout} CLI runs the client in its own process with the client's output and exit status`,
    { timeout: 30000 },
    async (t) => {
      for (const [mode, args] of outcomes) {
        const direct = await (await command(t, mode, { entry: client, args })).result();
        const run = await command(t, mode, { entry, args });
        assert.deepEqual(await run.result(), direct, args.join(' '));
        if (mode === 'success' && args[0] === 'me' && args[1] !== 'extra')
          assert.equal((await run.request()).pid, run.child.pid, 'one process, not two');
      }
    },
  );

test('CLI reads message text from stdin in its own process', { timeout: 10000 }, async (t) => {
  const text = 'Multi-line stdin\n$HOME stays literal 👋\n';
  for (const entry of Object.values(launchers)) {
    const run = await command(t, 'success', {
      entry,
      args: ['team-send', '--file', '-', '--idempotency-key', 'stdin-fixture'],
      input: text,
    });
    const result = await run.result();
    assert.equal(result.code, 0, result.stderr);
    const request = await run.request();
    assert.equal(request.pid, run.child.pid);
    assert.equal(request.method, 'POST');
    assert.deepEqual(JSON.parse(request.body), {
      thread_id: 'thr_team',
      type: 'text',
      content: text,
    });
  }
});

test(
  'CLI reports an unhandled rejection as the client process did',
  { timeout: 10000 },
  async (t) => {
    const direct = await (await command(t, 'reject', { entry: client })).result();
    assert.equal(direct.code, 1);
    for (const entry of Object.values(launchers)) {
      const launched = await (await command(t, 'reject', { entry })).result();
      assert.equal(launched.code, direct.code);
      assert.equal(launched.signal, null);
      assert.equal(launched.stdout, '');
      // Node's report: the line that rejected, the error and the Node version.
      for (const part of ['Error: Fixture unhandled rejection', 'Node.js ' + process.version])
        assert.ok(launched.stderr.includes(part), launched.stderr);
      // Each run has its own fixture directory; the rejecting file and line are the same.
      const site = (stderr) => /fetch\.mjs:\d+$/.exec(stderr.split('\n')[0])?.[0];
      assert.equal(site(launched.stderr), site(direct.stderr));
      assert.ok(site(direct.stderr), direct.stderr);
    }
  },
);
