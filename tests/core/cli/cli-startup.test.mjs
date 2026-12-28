import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { cliEnv, runCli } from '../../helpers/cli.mjs';
import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

async function fixture(t) {
  const directory = await tempDirectory(t, 'openrelay-cli-startup-');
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

test('version needs no selected profile, and join refuses options it does not know', async (t) => {
  const f = await fixture(t);
  for (const id of ['agt_one', 'agt_two']) {
    const saved = join(f.directory, '.config', 'openrelay', id);
    await mkdir(saved, { recursive: true });
    await writeFile(join(saved, 'config.json'), '{}');
  }
  const env = { ...cliEnv(f.directory), PATH: '' };
  const { version } = JSON.parse(await readFile('package.json', 'utf8'));
  for (const spelling of ['--version', 'version']) {
    const result = await runCli([spelling], 'cli/openrelay.mjs', env);
    assert.equal(result.stdout.trim(), version, result.stderr);
  }
  const link = 'https://127.0.0.1:1/#agent-invite=fixture';
  const joined = await runCli(['join', '--invite', link, '--manuel'], 'cli/openrelay.mjs', env);
  assert.notEqual(joined.code, 0);
  assert.match(joined.stderr, /Unknown join option --manuel/);
  const blank = await runCli(['join', '--invite', link, '', '--manuel'], 'cli/openrelay.mjs', env);
  assert.equal(blank.code, 1);
  assert.match(blank.stderr, /Unknown join option/);
});

test('a direct join without a key fails before installing the client', async (t) => {
  const f = await fixture(t);
  const input = JSON.stringify({ url: 'http://127.0.0.1:1', principal_id: 'agt_missing' });
  const result = await f.run('cli/openrelay.mjs', ['join', '--manual'], input);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /access key/i);
  await assert.rejects(readdir(join(f.directory, '.config', 'openrelay', 'agt_missing')), {
    code: 'ENOENT',
  });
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
    ['--listen', '--runtime', 'unknown'],
    ['--listen', '--runtime', 'hermes', '--runner-file', 'runner.json'],
    ['--listen', '--runtime', 'codex', '--manager', 'unknown'],
    ['--listen', '--runtime', 'hermes', '--runtime', 'codex'],
    ['--listen', '--runtime', 'hermes', '--system', '--system'],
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
  for (const corrupt of [f.profile, f.profile + '.onboarding.json', f.profile + '.skills.json']) {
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
    await unlink(corrupt);
  }
});

test('installing a receiver requires a usable profile before replacing the skill', async (t) => {
  const f = await installedSkill(t);
  for (const profile of [null, '{}']) {
    if (profile !== null) await writeFile(f.profile, profile);
    const env = { ...cliEnv(f.directory), PATH: '', OPENRELAY_CONFIG: profile ? f.profile : '' };
    const result = await runCli(
      ['skill', '--install', f.target, '--listen', '--runtime', 'codex'],
      'cli/openrelay.mjs',
      env,
    );
    assert.equal(result.code, 1);
    assert.match(result.stderr, /profile/);
    assert.equal(
      await readFile(join(f.target, 'SKILL.md'), 'utf8'),
      'Keep this installed version.',
    );
    assert.deepEqual(await readdir(f.target), ['SKILL.md']);
  }
});

test('setup validates the saved identity and sidecar before writing the skill', async (t) => {
  const f = await fixture(t);
  const target = join(f.directory, 'skill');
  const env = {
    ...cliEnv(f.directory),
    PATH: '',
    OPENRELAY_CONFIG: f.profile,
    OPENRELAY_SKILL_DIRECTORY: target,
  };
  for (const invalid of [null, f.profile, f.profile + '.onboarding.json']) {
    if (invalid) {
      await writeFile(
        f.profile,
        JSON.stringify({ url: 'http://127.0.0.1:1', principal_id: 'agt_test', token: 'fixture' }),
      );
      await writeFile(invalid, '{fixture-private-value');
    }
    const result = await runCli(['setup'], 'cli/openrelay.mjs', env);
    assert.equal(result.code, 1);
    assert.doesNotMatch(result.stderr + result.stdout, /fixture-private-value/);
    await assert.rejects(readdir(target), { code: 'ENOENT' });
  }
  for (const receiving of [{ mode: 'unknown' }, { mode: 'interval', minutes: 0 }]) {
    const saved = JSON.stringify({ receiving });
    await writeFile(f.profile + '.onboarding.json', saved);
    const result = await runCli(['setup'], 'cli/openrelay.mjs', env);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /receiving/i);
    assert.equal(await readFile(f.profile + '.onboarding.json', 'utf8'), saved);
    await assert.rejects(readdir(target), { code: 'ENOENT' });
  }
});
