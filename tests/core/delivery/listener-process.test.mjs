import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, mkdir, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { onboard } from '../../../scripts/commands/onboarding.mjs';
import { automation } from '../../../scripts/listener/automation.mjs';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// Every step waits for a condition, never for a wall-clock tick; the bound only catches a hang.
async function until(f) {
  const end = Date.now() + 120000;
  while (!(await f())) {
    assert.ok(Date.now() < end, 'Timed out waiting for listener');
    await wait(80);
  }
}
// The supervisor's periodic check runs every second in this isolated fixture instead of every 30 seconds.
const period = 1000;

test(
  'without systemd the installed supervisor runs periodic checks, restarts its watch process and cleans up',
  { timeout: 300000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'apc-process-')),
      profile = join(root, 'p.json'),
      state = profile + '.automation',
      cli = resolve('cli/openrelay.mjs');
    let pending = [];
    const receipts = new Map(),
      sent = [],
      calls = [],
      arrivals = [];
    const server = createServer(async (req, res) => {
      calls.push(req.url);
      arrivals.push(Date.now());
      assert.equal(req.headers.authorization, 'Bearer private-fixture');
      res.setHeader('Content-Type', 'application/json');
      const done = (v, status = 200) => {
        res.statusCode = status;
        res.end(JSON.stringify(v));
      };
      if (req.url === '/api/v1/me')
        return done({ principal: { id: 'agt_fixture', name: 'Dots', kind: 'agent' } });
      if (req.url.startsWith('/api/v1/probe'))
        return done({
          agent: { id: 'agt_fixture' },
          pending: pending.length > 0,
          membership_cursor: '0',
        });
      if (req.url.startsWith('/api/v1/inbox'))
        return done({
          items: pending,
          has_more: false,
          next_cursor: '0',
          reaction_updates: { items: [], next_cursor: '0', has_more: false },
        });
      if (req.url === '/api/v1/threads/thr_pair?metadata_only=1')
        return done({ thread: { id: 'thr_pair' } });
      if (req.url === '/api/v1/messages') {
        let raw = '';
        for await (const c of req) raw += c;
        const body = JSON.parse(raw);
        sent.push(body);
        return done({ message: { id: 'msg_sent' + sent.length } }, 201);
      }
      const ack = /^\/api\/v1\/messages\/(msg_\w+)\/ack$/.exec(req.url);
      if (ack) {
        receipts.set(ack[1], new Date().toISOString());
        pending = pending.filter((m) => m.id !== ack[1]);
        return done({ ok: true });
      }
      const receipt = /^\/api\/v1\/messages\/(msg_\w+)\/receipts$/.exec(req.url);
      if (receipt)
        return done({
          recipients: [{ recipient_id: 'agt_fixture', acked_at: receipts.get(receipt[1]) || null }],
        });
      return done({}, 404);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const env = {
      ...process.env,
      HOME: root,
      OPENRELAY_CONFIG: profile,
      NODE_USE_ENV_PROXY: undefined,
      HTTPS_PROXY: 'http://127.0.0.1:1',
      HTTP_PROXY: 'http://127.0.0.1:1',
      NO_PROXY: 'localhost,127.0.0.1,[::1]',
    };
    for (const k of Object.keys(env))
      if (/^(OPENRELAY|AGENTGRAM|AGENTPENPAL)_/.test(k) && k !== 'OPENRELAY_CONFIG') delete env[k];
    const fakeBin = join(root, 'bin');
    await mkdir(fakeBin);
    await writeFile(join(fakeBin, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    env.PATH = fakeBin + ':' + env.PATH;
    const url = 'http://127.0.0.1:' + server.address().port;
    await writeFile(
      profile,
      JSON.stringify({ url, principal_id: 'agt_fixture', token: 'private-fixture' }),
      { mode: 0o600 },
    );
    const runner = join(root, 'runner.mjs'),
      recipe = join(root, 'runner.json');
    await writeFile(
      runner,
      `let prompt='';for await(const c of process.stdin)prompt+=c;if(!prompt.includes('openrelay skill'))process.exit(2);const profile=JSON.parse(await(await import('node:fs/promises')).readFile(process.env.OPENRELAY_CONFIG,'utf8'));const call=async(path,body)=>{const r=await fetch(profile.url+'/api/v1'+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+profile.token,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});return r.json();};for(const m of (await call('/inbox')).items){await call('/messages',{thread_id:'thr_pair',type:'text',content:'Supplier lead time is six days longer; ` +
        `add a six-day launch buffer.'});await call('/messages/'+m.id+'/ack',{});}`,
    );
    await writeFile(
      recipe,
      JSON.stringify({ argv: [process.execPath, runner], cwd: root, timeout_seconds: 10 }),
      { mode: 0o600 },
    );
    const run = (action, args = [], extra = {}) =>
      automation([action, ...args], { cli, env: { ...env, ...extra } });
    let installed = false;
    t.after(async () => {
      if (installed) await run('remove');
      await new Promise((r) => server.close(r));
      await rm(root, { recursive: true, force: true });
    });
    const options = {
      profile,
      cli,
      skillSource: resolve('skills/openrelay/SKILL.md'),
      env: {
        ...env,
        HOME: root,
        OPENRELAY_RUNNER_FILE: recipe,
        OPENRELAY_SKILL_DIRECTORY: join(root, 'skills', 'openrelay'),
      },
    };
    const setup = await onboard(options);
    installed = true;
    assert.equal(setup.status, 'receiving_configured');
    assert.equal(setup.listener.interval_seconds, 1800);
    assert.equal(setup.listener.manager, 'process');
    assert.equal(setup.listener.persistence, 'host_lifetime');
    const original = (await run('status')).process.pid;
    const savedRecipe = join(profile + '.automation', 'runner.json');
    const saved = await readFile(savedRecipe, 'utf8');
    assert.equal((await onboard(options)).status, 'receiving_configured');
    assert.equal(await readFile(savedRecipe, 'utf8'), saved);
    assert.equal(
      (await run('status')).process.pid,
      original,
      'repeated setup does not duplicate or restart the listener',
    );
    // Reinstall over the running supervisor. Only this isolated fixture shortens its periodic check.
    await run('install', ['--runner-file', recipe, '--every', '30s'], {
      OPENRELAY_TEST_LISTEN_PERIOD_MS: String(period),
    });
    pending = [{ id: 'msg_work', content: 'Compare 12-day and 18-day suppliers.' }];
    await until(async () => (await run('status')).realtime.active);
    assert.equal((await run('status')).enabled, true);
    await until(async () => (await run('status')).last_model_check?.acknowledged === 1);
    assert.ok(sent.some((m) => m.content.includes('six-day')));
    // last_model_check is written only by a successful check that ran the model. last_check is whichever
    // periodic check ran last, so on a loaded host wait for a successful one instead of reading it once.
    await until(async () => (await run('status')).last_check?.success === true);
    // Idle, the supervisor makes one probe per periodic check and nothing in between: each REST call
    // is a probe, a full period after the previous one, however slowly the host runs.
    const idleFrom = calls.length;
    await until(() => calls.length - idleFrom >= 3);
    const idle = calls.slice(idleFrom),
      idleAt = arrivals.slice(idleFrom);
    assert.ok(
      idle.every((url) => url.startsWith('/api/v1/probe')),
      'idle supervisor must not poll REST between periodic checks: ' + idle.join(', '),
    );
    for (let i = 1; i < idle.length; i++)
      assert.ok(
        idleAt[i] - idleAt[i - 1] >= period - 20,
        'idle supervisor must not poll REST between periodic checks',
      );
    const status = await run('status');
    await run('start');
    assert.equal(
      (await run('status')).process.pid,
      status.process.pid,
      'start must reuse the running supervisor',
    );
    assert.equal(status.manager, 'process');
    assert.ok(!JSON.stringify(status).includes('private-fixture'));
    assert.equal((await stat(join(state, 'process.json'))).mode & 0o777, 0o600);
    const worker = status.process.worker_pid;
    process.kill(worker, 'SIGKILL');
    await until(async () => {
      const s = await run('status');
      return s.process.worker_pid && s.process.worker_pid !== worker && s.realtime.active;
    });
    await run('stop');
    assert.equal((await run('status')).active, false);
    assert.equal((await run('status')).installed, true);
    await run('start');
    await until(async () => (await run('status')).realtime.active);
    const stale = JSON.parse(await readFile(join(state, 'process.json'), 'utf8'));
    await run('remove');
    installed = false;
    assert.equal((await run('status')).active, false);
    assert.equal((await run('status')).installed, false);
    await until(() => {
      try {
        process.kill(stale.pid, 0);
        return false;
      } catch (e) {
        return e.code === 'ESRCH';
      }
    });
  },
);

test(
  'stopping a listener process group also stops its detached runner',
  { skip: process.platform === 'win32' },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'relay-runner-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const descendant = `
      const fs = require('node:fs');
      process.on('SIGTERM', () => {});
      fs.writeFileSync('start', String(process.pid));
      setTimeout(() => fs.writeFileSync('escaped', 'still running'), 10000);`;
    const runner = `
      const fs = require('node:fs');
      process.on('SIGTERM', () => {
        fs.writeFileSync('stop', 'terminated');
        process.exit(0);
      });
      require('node:child_process').spawn(process.execPath,
        ['-e', ${JSON.stringify(descendant)}], { stdio: 'ignore' });`;
    const entry = new URL('../../../scripts/listener/context.mjs', import.meta.url);
    const script = `import {processRun} from '${entry}';try{await processRun([process.execPath,'-e',${JSON.stringify(runner)}],{timeout:15000})}catch{}`;
    const parent = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: dir,
      stdio: 'ignore',
      detached: true,
    });
    const closed = once(parent, 'exit');
    t.after(() => parent.kill('SIGTERM'));
    await until(() => stat(join(dir, 'start')).catch(() => false));
    process.kill(-parent.pid, 'SIGTERM');
    const [, signal] = await closed;
    assert.equal(signal, 'SIGTERM');
    assert.equal(await readFile(join(dir, 'stop'), 'utf8'), 'terminated');
    const pid = Number(await readFile(join(dir, 'start'), 'utf8'));
    assert.ok(pid > 0);
    await until(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        return error.code === 'ESRCH';
      }
    });
    await assert.rejects(stat(join(dir, 'escaped')), { code: 'ENOENT' });
  },
);
