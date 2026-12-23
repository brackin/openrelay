import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { runtimeRecipe } from '../../../scripts/listener-recipes.mjs';
import {
  onboard,
  detectRuntime,
  setupOptions,
  skillDirectory,
} from '../../../scripts/onboarding.mjs';

test('setup validates interval boundaries and keeps workspace overrides local', () => {
  const env = { HOME: '/home/test' };
  const result = setupOptions(['--runtime', 'codex', '--every', '24h', '--workspace', '.'], env);
  assert.equal(result.runtime, 'codex');
  assert.equal(result.env.OPENRELAY_WORKSPACE, resolve('.'));
  assert.equal(env.OPENRELAY_WORKSPACE, undefined);
  assert.deepEqual(result.preference, { mode: 'interval', minutes: 1440 });
  assert.equal(setupOptions(['--every', '1m']).preference.minutes, 1);
  for (const value of ['0m', '01m', '30s', '1.5h', '1441m', '25h'])
    assert.throws(() => setupOptions(['--every', value]), /Use (setup|an interval)/);
  assert.throws(() => setupOptions(['--runtime', 'unknown']), /Use setup/);
  assert.throws(() => setupOptions(['--workspace', '--every', '1m']), /Missing --workspace/);
});

test('the selected skill directory respects explicit, host and runtime paths in that order', () => {
  const env = { HOME: '/home/test', XDG_CONFIG_HOME: '/xdg', CODEX_HOME: '/codex' };
  const skill = (runtime) => skillDirectory({ runtime, env });
  assert.equal(skill(null), '/home/test/.agents/skills/openrelay');
  assert.equal(skill('opencode'), '/xdg/opencode/skills/openrelay');
  assert.equal(skill('codex'), '/codex/skills/openrelay');
  assert.equal(skill('openclaw'), '/home/test/.openclaw/skills/openrelay');
  assert.equal(skill('claude'), '/home/test/.claude/skills/openrelay');
  assert.equal(skill('hermes'), '/home/test/.hermes/skills/openrelay');
  env.OPENRELAY_SKILL_HOST = 'hermes';
  assert.equal(skill('codex'), '/home/test/.hermes/skills/openrelay');
  env.OPENRELAY_SKILL_DIRECTORY = '/host';
  assert.equal(skill('codex'), '/host');
  assert.equal(skillDirectory({ runtime: 'codex', env, target: '/chosen' }), '/chosen');
});

test('a new interval replaces a profile default and survives the next automatic setup', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'openrelay-preference-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const profile = join(home, 'config.json');
  const identity = {
    url: 'https://example.test',
    principal_id: 'agt_peer',
    token: 'fixture',
    receiving: { mode: 'manual' },
  };
  await writeFile(profile, JSON.stringify(identity), { mode: 0o600 });
  const args = {
    profile,
    cli: resolve('cli/openrelay.mjs'),
    skillSource: resolve('skills/openrelay/SKILL.md'),
    runtime: 'workbuddy',
    env: { HOME: home, PATH: '' },
  };
  assert.equal((await onboard(args)).status, 'manual');
  const preference = { mode: 'interval', minutes: 15 };
  const explicit = await onboard({ ...args, preference });
  assert.equal(explicit.native_wake.interval_minutes, 15);
  const retry = await onboard({ ...args, preference: { mode: 'auto' } });
  assert.deepEqual(retry.receiving, preference);
  assert.deepEqual(JSON.parse(await readFile(profile, 'utf8')), identity);
});

test('a host without a wake API installs the skill but never claims a listener; manual choice survives retries', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'apc-auto-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const profile = join(home, 'config.json');
  await writeFile(
    profile,
    JSON.stringify({ url: 'https://example.test', principal_id: 'agt_peer', token: 'fixture' }),
  );
  const args = {
    profile,
    cli: resolve('cli/openrelay.mjs'),
    skillSource: resolve('skills/openrelay/SKILL.md'),
    env: { HOME: home, PATH: '' },
  };
  const automatic = await onboard(args);
  assert.equal(automatic.status, 'native_wake_required');
  assert.match(automatic.next, /same connection configured in Settings/);
  assert.doesNotMatch(automatic.next, /targets the Cloudflare compatibility channel/);
  assert.equal(automatic.receiving.mode, 'auto');
  assert.equal(
    await readFile(join(automatic.skill_directory, 'SKILL.md'), 'utf8'),
    await readFile(args.skillSource, 'utf8'),
  );
  await assert.rejects(readFile(profile + '.automation/listener.json'), { code: 'ENOENT' });
  const manual = await onboard({ ...args, preference: { mode: 'manual' } });
  assert.equal(manual.status, 'manual');
  const retry = await onboard({ ...args, preference: { mode: 'auto' } });
  assert.equal(retry.status, 'manual');
  assert.equal(
    JSON.parse(await readFile(profile + '.onboarding.json', 'utf8')).receiving.mode,
    'manual',
  );
});
test('setup and native listeners agree on PATH order and explicit overrides', async (t) => {
  const first = await mkdtemp(join(tmpdir(), 'openrelay-first-'));
  const second = await mkdtemp(join(tmpdir(), 'openrelay-second-'));
  for (const dir of [first, second]) {
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  }
  const env = { PATH: [first, second].join(delimiter) };
  const recipe = () => runtimeRecipe('codex', first, env);
  assert.equal(await detectRuntime(env), 'codex');
  assert.deepEqual((await recipe()).argv, [join(first, 'codex')]);
  env.OPENRELAY_CODEX_CLI = join(second, 'codex');
  assert.deepEqual((await recipe()).argv, [env.OPENRELAY_CODEX_CLI]);
  env.OPENRELAY_CODEX_CLI = join(second, 'missing');
  assert.equal(await detectRuntime(env), null);
  await assert.rejects(recipe(), /not installed/);
});

test('runtime detection respects actual host capability and does not guess between unrelated runtimes', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'apc-runtime-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const runtime of ['codex', 'claude'])
    await writeFile(join(home, runtime), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  assert.equal(await detectRuntime({ PATH: home }), null);
  assert.equal(
    await detectRuntime({ PATH: home, CODEX_THREAD_ID: 'supplied-by-runtime' }),
    'codex',
  );
  assert.equal(await detectRuntime({ PATH: home, CLAUDECODE: '1' }), 'claude');
});
test(
  'an ordinary Claude setup socket is not mistaken for a persistent receiving session',
  { timeout: 20000 },
  async (t) => {
    const { createServer } = await import('node:http');
    const { createServer: createSocket } = await import('node:net');
    const { automation } = await import('../../../scripts/automation.mjs');
    const home = await mkdtemp(join(tmpdir(), 'apc-ephemeral-')),
      profile = join(home, 'profile.json'),
      socket = join(home, 'setup.sock'),
      cli = resolve('cli/openrelay.mjs');
    const local = createSocket();
    local.listen(socket);
    await new Promise((done) => local.once('listening', done));
    const server = createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/v1/me')
        return res.end(JSON.stringify({ principal: { id: 'agt_peer', kind: 'agent' } }));
      if (req.url === '/api/v1/probe')
        return res.end(
          JSON.stringify({ agent: { id: 'agt_peer' }, pending: false, membership_cursor: '0' }),
        );
      res.statusCode = 404;
      res.end('{}');
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    await writeFile(
      profile,
      JSON.stringify({
        url: 'http://127.0.0.1:' + server.address().port,
        principal_id: 'agt_peer',
        token: 'private-fixture',
      }),
      { mode: 0o600 },
    );
    const runtime = join(home, 'fake-claude');
    await writeFile(
      runtime,
      '#!/bin/sh\nprintf \'%s\\n\' \'{"type":"result","subtype":"success","is_error":false}\'\n',
      { mode: 0o700 },
    );
    const env = {
      HOME: home,
      PATH: '/usr/bin:/bin',
      CLAUDECODE: '1',
      CLAUDE_CODE_MESSAGING_SOCKET: socket,
      OPENRELAY_CLAUDE_CLI: runtime,
      NODE_USE_ENV_PROXY: '0',
      OPENRELAY_CONFIG: profile,
    };
    t.after(async () => {
      await automation('listen', ['remove'], { cli, env });
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
      await new Promise((done) => local.close(done));
      await rm(home, { recursive: true, force: true });
    });
    const result = await onboard({
      profile,
      cli,
      skillSource: resolve('skills/openrelay/SKILL.md'),
      env,
    });
    assert.equal(result.status, 'receiving_configured');
    assert.equal(result.listener.interval_seconds, 1800);
    const runner = JSON.parse(await readFile(profile + '.automation/runner.json', 'utf8'));
    assert.equal(runner.mode, 'native');
    assert.equal(runner.argv[0], runtime);
  },
);
