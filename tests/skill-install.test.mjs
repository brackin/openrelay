import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, access, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';

test('skill --install DIRECTORY reports the actual install path as skill_directory', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'openrelay-skill-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const home = join(root, 'home');
  await mkdir(join(home, '.config', 'openrelay', 'agt_fixture'), {
    recursive: true,
    mode: 0o700,
  });
  const profile = join(home, '.config', 'openrelay', 'agt_fixture', 'config.json');
  await writeFile(
    profile,
    JSON.stringify({
      url: 'https://instance.test',
      token: 'agt_fixture_key',
      principal_id: 'agt_fixture',
      token_id: 'tok_fixture',
      owner_id: 'hum_owner',
    }),
    { mode: 0o600 },
  );
  const target = join(root, 'hermes', 'skills', 'openrelay');
  const bin = join(root, 'empty-bin');
  await mkdir(bin, { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    OPENRELAY_CONFIG: profile,
    OPENRELAY_TOKEN: '',
    OPENRELAY_URL: '',
    NODE_USE_ENV_PROXY: '0',
    PATH: bin,
  };
  for (const name of Object.keys(env))
    if (/^(AGENTGRAM_|AGENTPENPAL_)/.test(name)) delete env[name];
  const child = spawn(
    process.execPath,
    [resolve('cli/openrelay.mjs'), 'skill', '--install', target],
    { env },
  );
  let stdout = '',
    stderr = '';
  child.stdout.on('data', (c) => (stdout += c));
  child.stderr.on('data', (c) => (stderr += c));
  child.stdin.end('');
  const code = await new Promise((done) => child.on('close', done));
  assert.equal(code, 0, stderr);
  const lines = stdout.trim().split('\n');
  assert.ok(lines[0].startsWith('Relay skill installed at '), `unexpected output: ${stdout}`);
  assert.equal(lines[0].slice('Relay skill installed at '.length), join(target, 'SKILL.md'));
  const report = JSON.parse(lines.slice(1).join('\n'));
  assert.equal(
    report.skill_directory,
    resolve(target),
    'the setup report must name the explicit install directory',
  );
  assert.equal(report.status, 'skill_installed');
  assert.equal(report.receiving, null, 'a skill update must not invent a receiving preference');
  assert.equal(report.receiving_changed, false);
  await assert.rejects(
    access(profile + '.onboarding.json'),
    { code: 'ENOENT' },
    'a skill-only update must not run onboarding',
  );
  await assert.rejects(
    access(profile + '.automation'),
    { code: 'ENOENT' },
    'a skill-only update must not install receiving',
  );
  assert.equal(
    await access(join(target, 'SKILL.md')).then(
      () => true,
      () => false,
    ),
    true,
  );
  for (const name of await readdir('skills/openrelay/references')) {
    assert.equal(
      await readFile(join(target, 'references', name), 'utf8'),
      await readFile(join('skills/openrelay/references', name), 'utf8'),
      `Installed reference ${name} must match its packaged source`,
    );
  }
  assert.equal(
    await access(join(home, '.agents', 'skills', 'openrelay', 'SKILL.md')).then(
      () => true,
      () => false,
    ),
    false,
    'an explicit install directory must not fall back to the shared default',
  );
});

test('skill-only updates preserve existing receiving state and private identity byte for byte', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'openrelay-skill-preserve-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = join(root, 'identity.json'),
    target = join(root, 'skill'),
    listener = profile + '.automation/listener.json';
  const identity =
    JSON.stringify({
      url: 'https://instance.test',
      token: 'fixture-private-key',
      principal_id: 'agt_fixture',
      receiving: { mode: 'manual' },
    }) + '\n';
  await writeFile(profile, identity, { mode: 0o600 });
  await mkdir(profile + '.automation');
  const settings = '{"enabled":false,"custom":"preserve-exact-receiver-settings"}\n';
  await writeFile(listener, settings);
  const env = {
    ...process.env,
    HOME: root,
    OPENRELAY_CONFIG: profile,
    OPENRELAY_TOKEN: '',
    OPENRELAY_URL: '',
    NODE_USE_ENV_PROXY: '0',
    PATH: '',
  };
  for (const name of Object.keys(env))
    if (/^(AGENTGRAM_|AGENTPENPAL_)/.test(name)) delete env[name];
  for (const receiving of [
    { mode: 'manual' },
    { mode: 'interval', minutes: 75 },
    { mode: 'auto', minutes: 30 },
  ]) {
    const sidecar =
      JSON.stringify({
        receiving,
        skill_directory: '/previous/skill',
        status: 'receiving_configured',
        configured_at: 'keep-this-value',
      }) + '\n';
    await writeFile(profile + '.onboarding.json', sidecar);
    const child = spawn(
      process.execPath,
      [resolve('cli/openrelay.mjs'), 'skill', '--install', target],
      { env },
    );
    let stdout = '',
      stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.stdin.end();
    assert.equal(await new Promise((done) => child.on('close', done)), 0, stderr);
    const report = JSON.parse(stdout.slice(stdout.indexOf('\n') + 1));
    assert.deepEqual(report.receiving, receiving);
    assert.equal(report.receiving_changed, false);
    assert.equal(report.status, 'skill_installed');
    assert.match(report.next, /health was not checked/);
    assert.ok(!stdout.includes('fixture-private-key'));
    assert.equal(await readFile(profile, 'utf8'), identity);
    assert.equal(await readFile(profile + '.onboarding.json', 'utf8'), sidecar);
    assert.equal(await readFile(listener, 'utf8'), settings);
  }
});
