import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { cliEnv, cliFixture, runCli, serveCli } from '../../helpers/cli.mjs';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { runtimeRecipe } from '../../../scripts/listener/recipes.mjs';
import {
  onboard,
  detectRuntime,
  setupOptions,
  skillDirectory,
} from '../../../scripts/commands/onboarding.mjs';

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
  assert.throws(() => setupOptions(['--workspace', '/a', '--workspace', '/b']), /Duplicate/);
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

test('coordination CLI uses the selected private profile and only reads', async (t) => {
  const calls = [];
  const { root: directory, url } = await cliFixture(t, (req, res) => {
    calls.push({ method: req.method, auth: req.headers.authorization });
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        version: 3,
        ...(req.url.endsWith('/coordination')
          ? { instructions: 'Use short targeted questions.' }
          : {}),
      }),
    );
  });
  const profile = join(directory, 'identity.json');
  const identity = {
    url,
    token: 'fixture-only-private-key',
    principal_id: 'agt_peer',
    receiving: { mode: 'manual' },
  };
  await writeFile(profile, JSON.stringify(identity), { mode: 0o600 });
  const run = async (args) => {
    const { code, stdout, stderr } = await runCli(args, 'cli/openrelay.mjs', {
      ...cliEnv(directory),
      OPENRELAY_CONFIG: profile,
    });
    assert.equal(code, 0, stderr);
    assert.ok(!stdout.includes(identity.token));
    return JSON.parse(stdout);
  };
  assert.equal((await run(['coordination'])).version, 3);
  assert.equal((await run(['coordination', 'check'])).version, 3);
  assert.deepEqual(
    calls.map((call) => call.method),
    ['GET', 'GET'],
  );
  assert.ok(calls.every((call) => call.auth === 'Bearer ' + identity.token));
  assert.deepEqual(JSON.parse(await readFile(profile, 'utf8')), identity);
});

test('a restored manual profile stays manual until a new interval overrides it', async (t) => {
  const home = await tempDirectory(t, 'openrelay-preference-');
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
    env: { HOME: home, PATH: '' },
  };
  const restored = await onboard(args);
  assert.equal(restored.status, 'manual');
  assert.deepEqual(restored.receiving, identity.receiving);
  assert.deepEqual(
    JSON.parse(await readFile(profile + '.onboarding.json', 'utf8')).receiving,
    identity.receiving,
  );
  assert.deepEqual(JSON.parse(await readFile(profile, 'utf8')), identity);
  const preference = { mode: 'interval', minutes: 15 };
  const explicit = await onboard({ ...args, preference });
  assert.equal(explicit.status, 'native_wake_required');
  assert.deepEqual(explicit.receiving, preference);
  const retry = await onboard({ ...args, preference: { mode: 'auto' } });
  assert.deepEqual(retry.receiving, preference);
  assert.deepEqual(JSON.parse(await readFile(profile, 'utf8')), identity);
});

test('a host without a wake API installs the skill but never claims a listener; manual choice survives retries', async (t) => {
  const home = await tempDirectory(t, 'apc-auto-');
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
  const first = await tempDirectory(t, 'openrelay-first-');
  const second = await tempDirectory(t, 'openrelay-second-');
  for (const dir of [first, second]) {
    await writeFile(join(dir, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  }
  const directory = await tempDirectory(t, 'openrelay-shadow-');
  await mkdir(join(directory, 'codex'));
  const env = { PATH: [directory, first, second].join(delimiter) };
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
  const home = await tempDirectory(t, 'apc-runtime-');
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
    const { createServer: createSocket } = await import('node:net');
    const { automation } = await import('../../../scripts/listener/automation.mjs');
    const home = await mkdtemp(join(tmpdir(), 'apc-ephemeral-')),
      profile = join(home, 'profile.json'),
      socket = join(home, 'setup.sock'),
      cli = resolve('cli/openrelay.mjs');
    const local = createSocket();
    local.listen(socket);
    await new Promise((done) => local.once('listening', done));
    const url = await serveCli(t, (req, res) => {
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
    await writeFile(
      profile,
      JSON.stringify({
        url,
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
    // The listener must still be able to read its profile during removal.
    t.after(() => automation(['remove'], { cli, env }));
    t.after(() => new Promise((done) => local.close(done)));
    t.after(() => rm(home, { recursive: true, force: true }));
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
