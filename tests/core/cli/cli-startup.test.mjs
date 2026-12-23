import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cliEnv, runCli } from '../../helpers/cli.mjs';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'openrelay-cli-startup-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const profile = join(directory, 'identity.json');
  const env = { ...cliEnv(directory), OPENRELAY_CONFIG: profile, PATH: '' };
  const run = (entry, args, input) => runCli(args, entry, env, input);
  return { directory, profile, run };
}

test('help works without a readable identity and never waits for private connection input', async (t) => {
  const f = await fixture(t);
  for (const entry of ['cli/openrelay.mjs', 'scripts/agent.mjs']) {
    for (const args of [
      ['connect', '--help'],
      ['reply', 'msg_fixture', '--file', '-', '--help'],
      ['--profile', 'invalid', '--help'],
    ]) {
      const result = await f.run(entry, args, null);
      assert.equal(result.code, 0, result.stderr);
      assert.match(
        result.stdout,
        args[0] === '--profile' ? /principals\s+Discover/ : new RegExp('Relay ' + args[0] + '\\n'),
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
    const incoming = await f.run('scripts/agent.mjs', ['connect'], content);
    assert.equal(incoming.code, 1);
    assert.match(incoming.stderr, /Connection config must/);
    assert.ok(!(incoming.stdout + incoming.stderr).includes('fixture-private-value'));
    assert.equal(await readFile(f.profile, 'utf8'), content);
  }
});

async function installedSkill(t) {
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
  return { ...f, target, identity };
}

test('invalid skill installation options cannot overwrite an existing skill or configure receiving', async (t) => {
  const f = await installedSkill(t);
  const { target, identity } = f;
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
  const f = await installedSkill(t);
  const { target, identity } = f;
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
