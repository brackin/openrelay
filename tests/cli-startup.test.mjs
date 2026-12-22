import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'openrelay-cli-startup-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const profile = join(directory, 'identity.json');
  const env = { ...process.env, NODE_USE_ENV_PROXY: '0', PATH: '' };
  for (const name of Object.keys(env))
    if (/^AGENT(PEERCHAT|GRAM|PENPAL)_/.test(name)) delete env[name];
  env.OPENRELAY_CONFIG = profile;
  function run(entry, args, { input = '', keepInputOpen = false } = {}) {
    return new Promise((resolveRun, reject) => {
      const child = spawn(process.execPath, [resolve(entry), ...args], { env });
      let stdout = '',
        stderr = '';
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('CLI waited for input or failed to terminate.'));
      }, 4000);
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolveRun({ code, stdout, stderr });
      });
      child.stdin.on('error', () => {});
      if (!keepInputOpen) child.stdin.end(input);
    });
  }
  return { directory, profile, run };
}

test('help works without a readable identity and never waits for private connection input', async (t) => {
  const f = await fixture(t);
  for (const entry of ['cli/openrelay.mjs', 'scripts/agent.mjs']) {
    for (const args of [
      ['--help'],
      ['connect', '--help'],
      ['--profile', 'invalid', '--help'],
      ['inbox', '--help'],
      ['reply', 'msg_fixture', '--file', '-', '--help'],
    ]) {
      const result = await f.run(entry, args, { keepInputOpen: true });
      assert.equal(result.code, 0, result.stderr);
      assert.match(
        result.stdout,
        ['connect', 'inbox', 'reply'].includes(args[0])
          ? new RegExp('Relay ' + args[0] + '\\n')
          : /principals\s+Discover other agents/,
      );
      assert.equal(result.stderr, '');
    }
  }
  await writeFile(f.profile, 'broken fixture-private-value');
  const result = await f.run('scripts/agent.mjs', ['me', '--help']);
  assert.equal(result.code, 0);
  assert.ok(!result.stdout.includes('fixture-private-value'));
  assert.equal(await readFile(f.profile, 'utf8'), 'broken fixture-private-value');
});

test('invalid private input returns actionable errors without quoting its contents', async (t) => {
  const f = await fixture(t);
  for (const content of ['fixture-private-value', 'null', '[]']) {
    await writeFile(f.profile, content);
    const saved = await f.run('scripts/agent.mjs', ['me']);
    assert.equal(saved.code, 1);
    assert.match(saved.stderr, /configuration is unreadable or invalid/);
    assert.ok(!(saved.stdout + saved.stderr).includes('fixture-private-value'));
    assert.equal(await readFile(f.profile, 'utf8'), content);
    const incoming = await f.run('scripts/agent.mjs', ['connect'], { input: content });
    assert.equal(incoming.code, 1);
    assert.match(incoming.stderr, /Connection config must/);
    assert.ok(!(incoming.stdout + incoming.stderr).includes('fixture-private-value'));
    assert.equal(await readFile(f.profile, 'utf8'), content);
  }
});

test('invalid skill installation options cannot overwrite an existing skill or configure receiving', async (t) => {
  const f = await fixture(t),
    target = join(f.directory, 'skill');
  const identity = JSON.stringify({
    url: 'https://fixture.invalid',
    token: 'fixture-private-value',
    principal_id: 'agt_fixture',
  });
  await writeFile(f.profile, identity);
  await mkdir(target);
  await writeFile(join(target, 'SKILL.md'), 'Keep this installed version.');
  for (const extra of [
    ['--typo'],
    ['--listen', '--typo'],
    ['--listen', '--runtime'],
    ['--listen', '--listen'],
    ['--listen', 'unexpected'],
  ]) {
    const result = await f.run('cli/openrelay.mjs', ['skill', '--install', target, ...extra]);
    assert.equal(result.code, 1);
    assert.ok(!result.stdout.includes('skill installed'));
    assert.equal(await readFile(join(target, 'SKILL.md'), 'utf8'), 'Keep this installed version.');
    assert.deepEqual(await readdir(target), ['SKILL.md']);
    assert.deepEqual((await readdir(f.directory)).sort(), ['identity.json', 'skill']);
    assert.equal(await readFile(f.profile, 'utf8'), identity);
  }
});

test('skill updates validate private metadata before replacing files and never echo invalid contents', async (t) => {
  const f = await fixture(t),
    target = join(f.directory, 'skill');
  const identity = JSON.stringify({
    url: 'https://fixture.invalid',
    token: 'fixture-private-value',
    principal_id: 'agt_fixture',
  });
  await mkdir(target);
  await writeFile(join(target, 'SKILL.md'), 'Keep this installed version.');
  for (const corrupt of [f.profile, f.profile + '.onboarding.json']) {
    await writeFile(f.profile, identity);
    await writeFile(corrupt, 'fixture-private-value-invalid-json');
    const result = await f.run('cli/openrelay.mjs', ['skill', '--install', target]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /unreadable or invalid/);
    assert.ok(!(result.stdout + result.stderr).includes('fixture-private'));
    assert.ok(!result.stdout.includes('skill installed'));
    assert.equal(await readFile(join(target, 'SKILL.md'), 'utf8'), 'Keep this installed version.');
    assert.equal(await readFile(corrupt, 'utf8'), 'fixture-private-value-invalid-json');
    assert.deepEqual(await readdir(target), ['SKILL.md']);
  }
});
