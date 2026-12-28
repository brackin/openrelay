// openrelay update and client_update, against a disposable local instance that serves a newer
// fake release built from this build's own downloads. Every home, profile and skill directory is
// temporary; nothing reaches a real instance or a real agent installation.
import { simultaneous } from '../replay/simultaneous.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { installCli, runCli, runExecutable, serveCli } from '../../helpers/cli.mjs';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import pkg from '../../../package.json' with { type: 'json' };
import { packageFiles } from '../../../scripts/update/files.mjs';
import { automation } from '../../../scripts/listener/automation.mjs';

const current = pkg.version,
  newer = '9.9.9-update.1',
  marker = '<!-- fake newer release -->';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(check) {
  const end = Date.now() + 60000;
  while (!(await check())) {
    assert.ok(Date.now() < end, 'timed out');
    await wait(100);
  }
}

/** A gzip ustar archive with each file under package/, as npm pack writes it. */
function tarball(files) {
  const blocks = [];
  for (const [path, { bytes, mode }] of files) {
    const header = Buffer.alloc(512);
    header.write('package/' + path, 0, 100);
    header.write(mode.toString(8).padStart(7, '0') + '\0', 100);
    header.write('0000000\0', 108);
    header.write('0000000\0', 116);
    header.write(bytes.length.toString(8).padStart(11, '0') + '\0', 124);
    header.write('00000000000\0', 136);
    header.write('        ', 148);
    header.write('0', 156);
    header.write('ustar\0' + '00', 257);
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(header, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}
/** This build's file with every mention of its version naming the newer fake release. */
const renamed = (bytes) =>
  Buffer.from(bytes.toString('utf8').replaceAll(JSON.stringify(current), JSON.stringify(newer)));
/** An archive's files, edited for the fake release. */
function fakeArchive(archive, skillPrefix) {
  const files = packageFiles(archive);
  for (const [path, file] of files) {
    if (path === 'package.json') {
      const manifest = JSON.parse(file.bytes.toString('utf8'));
      file.bytes = Buffer.from(JSON.stringify({ ...manifest, version: newer }, null, 2) + '\n');
    } else if (path.endsWith('.mjs')) file.bytes = renamed(file.bytes);
    else if (path === skillPrefix + 'SKILL.md')
      file.bytes = Buffer.concat([file.bytes, Buffer.from('\n' + marker + '\n')]);
  }
  return files;
}
const builtRelease = (async () => {
  const standalone = renamed(await readFile('public/openrelay.mjs'));
  const packaged = fakeArchive(await readFile('dist/openrelay-cli.tgz'), '');
  /** @param {string} path */
  async function sourceArchive(path) {
    const source = fakeArchive(await readFile(path), 'skills/openrelay/');
    source.set('scripts/agent.mjs', {
      ...source.get('scripts/agent.mjs'),
      bytes: Buffer.concat([
        source.get('scripts/agent.mjs').bytes,
        Buffer.from('// ' + marker + '\n'),
      ]),
    });
    return tarball(source);
  }
  return {
    '/openrelay.mjs': standalone,
    '/openrelay-cli.tgz': tarball(packaged),
    '/openrelay-source.tgz': await sourceArchive('public/openrelay-source.tgz'),
  };
})();
function describe(files, version = newer) {
  const artifact = (path) => ({ path, sha256: sha256(files[path]), bytes: files[path].length });
  return {
    name: 'openrelay',
    version,
    minimum_version: '0.1.75-simple.1',
    command: 'openrelay update',
    guide_path: '/references/installation.md#update-an-existing-client',
    artifacts: {
      standalone: artifact('/openrelay.mjs'),
      package: artifact('/openrelay-cli.tgz'),
      source: artifact('/openrelay-source.tgz'),
    },
    notes: [
      { version: newer, changes: ['A fake change only the newer release has.'] },
      { version: current, changes: ['A change this CLI already has.'] },
      { version: '0.1.75-simple.1', changes: ['An older change.'] },
    ],
  };
}

/** A disposable instance: the fake release, its downloads and the API calls the CLI makes. */
async function instance(t) {
  const files = { ...(await builtRelease) };
  const state = {
    files,
    release: describe(files),
    allowed: true,
    advertised: newer,
    log: [],
  };
  state.url = await serveCli(t, async (request, response) => {
    const path = new URL(request.url, 'http://local').pathname;
    state.log.push(request.method + ' ' + path);
    if (Object.hasOwn(state.files, path)) {
      await state.beforeDownload?.(path);
      response.setHeader('Content-Type', 'application/octet-stream');
      return response.end(state.files[path]);
    }
    if (state.advertised) response.setHeader('X-OpenRelay-CLI-Version', state.advertised);
    response.setHeader('Content-Type', 'application/json');
    const reply = (value, status = 200) => {
      response.statusCode = status;
      response.end(JSON.stringify(value));
    };
    if (request.headers.authorization !== 'Bearer private-fixture-token')
      return reply({ error: { message: 'Unauthorized' } }, 401);
    const principal = { id: 'agt_fixture', name: 'Fixture', kind: 'agent' };
    if (path === '/api/v1/me') return reply({ principal });
    if (path === '/api/v1/client/release') {
      await state.beforeRelease?.();
      return reply({
        ...state.release,
        self_update: { allowed: state.allowed, updated_at: null },
      });
    }
    if (path === '/api/v1/status') return reply({ name: 'openrelay', version: newer });
    if (path === '/api/v1/probe')
      return reply({ agent: { id: 'agt_fixture' }, pending: false, membership_cursor: '0' });
    const coordination = {
      version: 1,
      instructions: 'Fixture policy.',
      hash: 'fixture',
      sha256: 'fixture',
      updated_at: '2026-12-01T00:00:00.000Z',
      release: { latest_cli_version: state.advertised },
    };
    if (path === '/api/v1/coordination') return reply(coordination);
    if (path === '/api/v1/inbox')
      return reply({
        ...(request.url.includes('include_context=1')
          ? { context: { principal, coordination } }
          : {}),
        items: [],
        has_more: false,
        next_cursor: '0',
        reaction_updates: { items: [], next_cursor: '0', has_more: false },
      });
    if (path === '/api/v1/receiver/wake') return reply({ supported: false, configured: false });
    return reply({ error: { message: 'Not found' } }, 404);
  });
  return state;
}

/** A disposable home with one saved profile and an installed skill. */
async function home(t, url) {
  const root = await mkdtemp(join(tmpdir(), 'openrelay-update-'));
  // node:test runs after-hooks in the order they were added, so anything that must stop before the
  // home is deleted (a running listener) goes in `stop` rather than its own t.after.
  /** @type {(() => Promise<unknown>)[]} */
  const stop = [];
  t.after(async () => {
    for (const step of stop) await step().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  const directory = join(root, 'home', '.config', 'openrelay', 'agt_fixture'),
    profile = join(directory, 'config.json'),
    skills = join(root, 'skills', 'openrelay'),
    bin = join(root, 'bin');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(
    profile,
    JSON.stringify({
      url,
      token: 'private-fixture-token',
      principal_id: 'agt_fixture',
      token_id: 'tok_fixture',
      owner_id: 'owner',
    }),
    { mode: 0o600 },
  );
  await cp('skills/openrelay', skills, { recursive: true });
  // No systemd here, so a listener is a process listener on every host.
  await mkdir(bin);
  await writeFile(join(bin, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const env = { ...process.env };
  for (const name of Object.keys(env))
    if (/^(OPENRELAY|AGENTGRAM|AGENTPENPAL)_|_PROXY$|_proxy$/.test(name)) delete env[name];
  Object.assign(env, {
    HOME: join(root, 'home'),
    PATH: bin + ':' + env.PATH,
    OPENRELAY_CONFIG: profile,
    OPENRELAY_SKILL_DIRECTORY: skills,
    NODE_USE_ENV_PROXY: '0',
  });
  return { root, directory, profile, skills, env, stop };
}
const run = (file, args, env) =>
  file.endsWith('.mjs') ? runCli(args, file, env) : runExecutable(file, args, env);
const downloads = (state) => state.log.filter((line) => !line.startsWith('GET /api/'));
async function unpack(archive, root) {
  for (const [path, { bytes, mode }] of packageFiles(await readFile(archive))) {
    const file = join(root, path);
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, bytes, { mode });
  }
}
/** The directory's files, with no update or backup file left behind. */
async function leftovers(directory) {
  return (await readdir(directory)).filter((name) => name.startsWith('.openrelay-'));
}
/** A standalone client copied into the profile directory, as install.mjs saves it. */
async function standaloneInstall(t) {
  const state = await instance(t);
  const place = await home(t, state.url);
  const cli = join(place.directory, 'openrelay.mjs');
  await cp('public/openrelay.mjs', cli);
  await chmod(cli, 0o750);
  await writeFile(
    join(place.directory, 'openrelay-client.json'),
    JSON.stringify({ version: current }) + '\n',
  );
  // The standalone install keeps the downloaded skill beside the client.
  await cp('skills/openrelay/SKILL.md', join(place.directory, 'SKILL.md'));
  return { state, place, cli };
}

// Use this build's distribution and its real manifest. Only the installed version is
// simulated so this regression runs offline, including from a source ZIP.
test('0.2.0 discovers the claim upgrade, installs it and keeps its identity', async (t) => {
  const { state, place, cli } = await standaloneInstall(t);
  state.release = JSON.parse(await readFile('public/openrelay-release.json', 'utf8'));
  state.advertised = state.release.version;
  for (const { path } of Object.values(state.release.artifacts))
    state.files[path] = await readFile('public' + path);
  const previous = '0.2.0';
  await writeFile(
    cli,
    (await readFile(cli, 'utf8')).replaceAll(JSON.stringify(current), JSON.stringify(previous)),
  );
  await writeFile(
    join(place.directory, 'openrelay-client.json'),
    JSON.stringify({ version: previous }),
  );
  const profile = await readFile(place.profile);
  const check = await run(cli, ['update', '--check'], place.env);
  assert.equal(check.code, 0, check.stderr);
  const report = JSON.parse(check.stdout);
  assert.equal(report.status, 'update_available');
  assert.equal(report.current_version, previous);
  assert.equal(report.latest_version, current);
  const changes = report.changes.flatMap((note) => note.changes);
  assert.ok(changes.some((line) => line.includes('openrelay claim ')));
  for (const line of state.release.notes.find((note) => note.version === previous).changes)
    assert.ok(!changes.includes(line), `already shipped: ${line}`);
  assert.ok(!changes.some((line) => line.includes('openrelay receipts --thread')));
  const update = await run(cli, ['update'], place.env);
  assert.equal(update.code, 0, update.stderr);
  assert.equal(JSON.parse(update.stdout).status, 'updated');
  assert.deepEqual(await readFile(cli), state.files['/openrelay.mjs']);
  assert.match((await run(cli, ['claim', '--help'], place.env)).stdout, /claim MESSAGE_ID/);
  const me = await run(cli, ['me'], place.env);
  assert.equal(me.code, 0, me.stderr);
  assert.equal(JSON.parse(me.stdout).principal.id, 'agt_fixture');
  assert.deepEqual(await readFile(place.profile), profile);
});

test('update --check reports the newer release and its changes without downloading or changing anything', async (t) => {
  const { state, place, cli } = await standaloneInstall(t);
  const before = await readFile(cli);
  const result = await run(cli, ['update', '--check'], place.env);
  assert.equal(result.code, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(
    {
      status: report.status,
      current: report.current_version,
      latest: report.latest_version,
      allowed: report.allowed,
      distribution: report.distribution,
      command: report.command,
      required: report.required,
    },
    {
      status: 'update_available',
      current,
      latest: newer,
      allowed: true,
      distribution: 'standalone',
      command: 'openrelay update',
      required: false,
    },
  );
  assert.deepEqual(report.changes, [
    { version: newer, changes: ['A fake change only the newer release has.'] },
  ]);
  assert.deepEqual(downloads(state), []);
  assert.deepEqual(await readFile(cli), before);

  // The same release as this CLI is current: nothing to do.
  state.release = describe(state.files, current);
  const same = await run(cli, ['update'], place.env);
  assert.equal(same.code, 0, same.stderr);
  assert.equal(JSON.parse(same.stdout).status, 'current');
  assert.deepEqual(downloads(state), []);
});

test('client_update appears only when the instance serves a newer CLI', async (t) => {
  const { state, place, cli } = await standaloneInstall(t);
  state.advertised = null;
  const plain = await run(cli, ['me'], place.env);
  assert.equal(plain.code, 0, plain.stderr);
  state.advertised = current;
  const same = await run(cli, ['me'], place.env);
  assert.equal(same.stdout, plain.stdout, 'a current CLI prints exactly what it printed before');
  assert.equal(same.stderr, '');
  const upToDate = await run(cli, ['start'], place.env);
  assert.equal(upToDate.code, 0, upToDate.stderr);
  assert.equal(JSON.parse(upToDate.stdout).client_update, undefined);
  const page = await run(cli, ['inbox', '--page'], place.env);
  assert.equal(page.code, 0, page.stderr);
  assert.equal(JSON.parse(page.stdout).client_update, undefined);
  assert.ok(
    !state.log.includes('GET /api/v1/client/release'),
    'a current CLI makes no extra request',
  );

  state.advertised = newer;
  const outdated = JSON.parse((await run(cli, ['me'], place.env)).stdout);
  assert.equal(outdated.principal.id, 'agt_fixture');
  assert.deepEqual(outdated.client_update, {
    current_version: current,
    latest_version: newer,
    required: false,
    allowed: true,
    command: 'openrelay update',
    notes: 'openrelay update --check',
    next: 'A newer CLI is available. Run openrelay update with this same executable and profile; it keeps your identity, profile and receiving setup.',
  });
  // Routine output names the release without notes that would repeat on
  // every wake until the update; update --check lists them.
  const short = outdated.client_update;
  const started = await run(cli, ['start'], { ...place.env, OPENRELAY_AUTO_UPDATE: '0' });
  assert.equal(started.code, 0, started.stderr);
  assert.deepEqual(JSON.parse(started.stdout).client_update, {
    ...short,
    notes: 'openrelay update --check',
  });
  const compactMe = JSON.parse((await run(cli, ['me', '--compact'], place.env)).stdout);
  assert.deepEqual(compactMe.client_update, JSON.parse(started.stdout).client_update);
  const report = JSON.parse((await run(cli, ['doctor'], place.env)).stdout);
  assert.equal(report.client_update.latest_version, newer);
  assert.equal(report.client_update.changes[0].version, newer);
  assert.deepEqual(
    JSON.parse((await run(cli, ['doctor', '--compact'], place.env)).stdout).client_update,
    short,
  );
  assert.equal(report.client.update_guidance.command, 'openrelay update');

  // Paged inbox writes and checkpoints its own output. Attach the notice before that write.
  for (const args of [[], ['--compact', '--no-updates', '--reaction-after', '0']]) {
    const before = state.log.length;
    const updated = await run(cli, ['inbox', '--page', ...args], place.env);
    assert.equal(updated.code, 0, updated.stderr);
    assert.equal(updated.stderr, '');
    assert.deepEqual(JSON.parse(updated.stdout), {
      ...JSON.parse(page.stdout),
      client_update: short,
    });
    assert.deepEqual(state.log.slice(before), ['GET /api/v1/inbox', 'GET /api/v1/client/release']);
  }

  // A bare inbox keeps its message array on stdout; the notice is one stderr line.
  const inbox = await run(cli, ['inbox'], place.env);
  assert.equal(inbox.code, 0, inbox.stderr);
  assert.deepEqual(JSON.parse(inbox.stdout), []);
  assert.equal(JSON.parse(inbox.stderr).client_update.latest_version, newer);

  state.allowed = false;
  const off = JSON.parse((await run(cli, ['me', '--compact'], place.env)).stdout);
  assert.equal(off.client_update.allowed, false);
  assert.match(off.client_update.next, /self-updates are off/);
});

test('a standalone update without a skill checks and replaces only the direct download', async (t) => {
  const { state, place, cli } = await standaloneInstall(t);
  await rm(join(place.directory, 'SKILL.md'));
  await rm(join(place.skills, 'SKILL.md'));
  const before = await readFile(cli);
  const good = state.files['/openrelay.mjs'];
  state.files['/openrelay.mjs'] = Buffer.concat([good, Buffer.from('\n// tampered\n')]);
  const failed = await run(cli, ['update'], place.env);
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /checksum/);
  assert.deepEqual(await readFile(cli), before);
  state.files['/openrelay.mjs'] = good;
  const updated = await run(cli, ['update'], place.env);
  assert.equal(updated.code, 0, updated.stderr);
  assert.equal(JSON.parse(updated.stdout).skills_refreshed, 0);
  assert.deepEqual(await readFile(cli), good);
  assert.deepEqual(downloads(state), ['GET /openrelay.mjs', 'GET /openrelay.mjs']);
});

test('update refuses when the owner turned it off, and a bad download leaves the install untouched', async (t) => {
  const { state, place, cli } = await standaloneInstall(t);
  const before = await readFile(cli),
    profile = await readFile(place.profile);
  state.allowed = false;
  let result = await run(cli, ['update'], place.env);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /self-updates are off in Settings/);
  assert.deepEqual(downloads(state), []);

  state.allowed = true;
  // The archive passes its own checksum, but the client must also match the standalone artifact.
  const files = packageFiles(state.files['/openrelay-cli.tgz']);
  function repack(bytes) {
    files.get('client.mjs').bytes = bytes;
    state.files['/openrelay-cli.tgz'] = tarball(files);
    state.release = describe(state.files);
  }
  const tampered = Buffer.from(state.files['/openrelay.mjs']);
  tampered[0] ^= 1;
  repack(tampered);
  result = await run(cli, ['update'], place.env);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /did not match the instance’s sha256 checksum\. Nothing was changed/);
  assert.deepEqual(await readFile(cli), before);
  assert.deepEqual(await leftovers(place.directory), []);

  // A matching checksum is not enough: the file must also pass node --check.
  state.files['/openrelay.mjs'] = Buffer.from(
    `const version = ${JSON.stringify(newer)};\nexport {;\n`,
  );
  repack(state.files['/openrelay.mjs']);
  const command = join(place.directory, 'openrelay');
  await cp(cli, command);
  for (const target of [cli, command]) {
    result = await runCli(['update'], target, place.env);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /did not pass node --check\. Nothing was changed/);
    assert.deepEqual(await readFile(target), before);
    assert.deepEqual(await leftovers(place.directory), []);
    assert.equal((await stat(target)).mode & 0o777, 0o750);
  }
  assert.deepEqual(await readFile(place.profile), profile);
  assert.equal((await readFile(join(place.skills, 'SKILL.md'), 'utf8')).includes(marker), false);

  // A download from anywhere but the saved instance is refused.
  result = await run(cli, ['update'], { ...place.env, OPENRELAY_URL: 'http://localhost:1' });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /only from the instance saved in your private profile/);
});

test(
  'a standalone update asked to stop still replaces the file, keeps the profile, refreshes the skill and restarts the listener',
  { timeout: 120000 },
  async (t) => {
    const { state, place, cli } = await standaloneInstall(t);
    const profile = await readFile(place.profile);
    const runner = join(place.root, 'runner.json');
    await writeFile(
      runner,
      JSON.stringify({ argv: [process.execPath, '-e', ''], cwd: place.root, timeout_seconds: 10 }),
      { mode: 0o600 },
    );
    const listen = (action, args = []) => automation([action, ...args], { cli, env: place.env });
    await listen('install', ['--runner-file', runner, '--manager', 'process']);
    place.stop.push(() => listen('remove'));
    await until(async () => (await listen('status')).process?.active);
    const supervisor = (await listen('status')).process.pid;

    const updating = spawn(process.execPath, [cli, 'update'], { env: place.env });
    let output = '';
    for (const stream of [updating.stdout, updating.stderr])
      stream.on('data', (chunk) => (output += chunk));
    const closed = once(updating, 'close');
    // Ctrl+C once the files are replaced must not leave the listener stopped.
    while (!(await readFile(cli)).equals(state.files['/openrelay.mjs'])) await wait(1);
    updating.kill('SIGINT');
    assert.deepEqual(await closed, [0, null], output);
    const report = JSON.parse(output);
    assert.equal(report.status, 'updated');
    assert.equal(report.from_version, current);
    assert.equal(report.to_version, newer);
    assert.equal(report.distribution, 'standalone');
    assert.equal(report.files_replaced, 2);
    assert.equal(
      report.skills_refreshed,
      2,
      'the skill directory and the SKILL.md beside the file',
    );
    assert.deepEqual(report.listener, { installed: true, manager: 'process', restarted: true });
    assert.deepEqual(report.checks, {
      version: { ok: true, version: newer },
      me: { ok: true, principal_id: 'agt_fixture' },
      doctor: report.checks.doctor,
    });
    assert.deepEqual(
      report.changes.map((entry) => entry.version),
      [newer],
    );

    assert.deepEqual(await readFile(cli), state.files['/openrelay.mjs']);
    assert.equal((await stat(cli)).mode & 0o777, 0o750, 'permissions are kept');
    assert.deepEqual(
      JSON.parse(await readFile(join(place.directory, 'openrelay-client.json'), 'utf8')),
      {
        version: newer,
      },
    );
    assert.deepEqual(await readFile(place.profile), profile, 'the profile is untouched');
    assert.ok((await readFile(join(place.skills, 'SKILL.md'), 'utf8')).includes(marker));
    assert.deepEqual(await leftovers(place.directory), []);
    // Only the release's own downloads, all from the saved instance.
    assert.deepEqual(downloads(state), ['GET /openrelay-cli.tgz']);
    assert.ok((await readFile(join(place.directory, 'SKILL.md'), 'utf8')).includes(marker));
    await until(async () => (await listen('status')).process?.active);
    assert.notEqual((await listen('status')).process.pid, supervisor, 'the listener restarted');
    // The new client runs and reports the new version.
    state.advertised = newer;
    const after = JSON.parse((await run(cli, ['doctor'], place.env)).stdout);
    assert.equal(after.client.version, newer);
    assert.equal(after.client_update, undefined);
  },
);

test(
  'a package update replaces the npm-installed openrelay package in place',
  { timeout: 120000 },
  async (t) => {
    const state = await instance(t);
    const place = await home(t, state.url);
    const prefix = join(place.root, 'tools');
    await installCli(prefix, place.env, 'openrelay-cli.tgz');
    const cli = join(prefix, 'bin', 'openrelay'),
      installed = join(prefix, 'lib', 'node_modules', 'openrelay-cli');
    // Preserve npm's installed permissions, including a restrictive umask.
    const installedMode = (await stat(cli)).mode & 0o777;
    assert.ok(installedMode & 0o100);
    // skill --install records its directory, so update refreshes that copy too.
    const extra = join(place.root, 'extra-skill');
    let result = await run(cli, ['skill', '--install', extra], place.env);
    assert.equal(result.code, 0, result.stderr);
    const profile = await readFile(place.profile);
    assert.equal((await run(cli, ['--version'], place.env)).stdout.trim(), current);

    result = await run(cli, ['update'], place.env);
    assert.equal(result.code, 0, result.stderr + result.stdout);
    const report = JSON.parse(result.stdout);
    assert.equal(report.status, 'updated');
    assert.equal(
      JSON.parse(await readFile(join(installed, 'package.json'), 'utf8')).name,
      'openrelay-cli',
    );
    assert.equal(report.distribution, 'package');
    assert.equal(report.skills_refreshed, 2);
    assert.deepEqual(report.listener, { installed: false, restarted: false });
    assert.equal(report.checks.version.ok, true);
    assert.equal((await run(cli, ['--version'], place.env)).stdout.trim(), newer);
    const archive = packageFiles(state.files['/openrelay-cli.tgz']);
    assert.deepEqual(
      await readFile(join(installed, 'client.mjs')),
      archive.get('client.mjs').bytes,
    );
    assert.equal((await stat(join(installed, 'openrelay.mjs'))).mode & 0o777, installedMode);
    for (const directory of [place.skills, extra])
      assert.ok((await readFile(join(directory, 'SKILL.md'), 'utf8')).includes(marker), directory);
    assert.deepEqual(await readFile(place.profile), profile);
    assert.deepEqual(await leftovers(installed), []);
    assert.deepEqual(downloads(state), ['GET /openrelay-cli.tgz']);
  },
);

test(
  'an openrelay source install updates only from its own archive and respects Git checkouts',
  { timeout: 120000 },
  async (t) => {
    const state = await instance(t);
    const place = await home(t, state.url);
    const root = join(place.root, 'source');
    await unpack('public/openrelay-source.tgz', root);
    const cli = join(root, 'cli', 'openrelay.mjs');
    await mkdir(join(root, '.git'));
    let result = await run(cli, ['update', '--check'], place.env);
    assert.equal(result.code, 0, result.stderr);
    assert.match(JSON.parse(result.stdout).next, /Git checkout\. Update it with git/);
    result = await run(cli, ['update'], place.env);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Git checkout/);
    assert.deepEqual(downloads(state), []);
    await rm(join(root, '.git'), { recursive: true });

    result = await run(cli, ['update', '--automatic', newer], place.env);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /does not support automatic updates/);
    assert.deepEqual(downloads(state), []);

    // A second instance finishes a newer update while this instance is listing its release.
    const manifest = join(root, 'package.json');
    const saved = await readFile(manifest, 'utf8');
    const advanced = JSON.stringify({ ...JSON.parse(saved), version: '10.0.0' });
    state.beforeRelease = () => writeFile(manifest, advanced);
    result = await run(cli, ['update'], place.env);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /installed CLI changed/);
    assert.equal(await readFile(manifest, 'utf8'), advanced);
    assert.deepEqual(downloads(state), []);
    delete state.beforeRelease;
    await writeFile(manifest, saved);

    result = await run(cli, ['update'], place.env);
    assert.equal(result.code, 0, result.stderr + result.stdout);
    const report = JSON.parse(result.stdout);
    assert.equal(report.status, 'updated');
    assert.equal(report.distribution, 'source');
    assert.equal(report.checks.version.version, newer);
    assert.equal(JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version, newer);
    assert.ok((await readFile(join(root, 'scripts', 'agent.mjs'), 'utf8')).endsWith(marker + '\n'));
    assert.ok(
      (await readFile(join(root, 'skills', 'openrelay', 'SKILL.md'), 'utf8')).includes(marker),
    );
    assert.ok((await readFile(join(place.skills, 'SKILL.md'), 'utf8')).includes(marker));
    assert.equal(JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).name, 'openrelay');
    assert.deepEqual(downloads(state), ['GET /openrelay-source.tgz']);
  },
);

test('archives with entries outside the package are refused', () => {
  const archive = (path) => tarball(new Map([[path, { bytes: Buffer.from('x'), mode: 0o644 }]]));
  assert.equal(packageFiles(archive('x')).get('x').bytes.toString(), 'x');
  for (const path of ['../escape.mjs', 'a/../../escape.mjs', '/etc/passwd', 'a\\b', '.hidden'])
    assert.throws(() => packageFiles(archive(path)), /unexpected entry/, path);
});

test('a saved agent updates on start without a prompt or a second inbox read', async (t) => {
  const { state, place, cli } = await standaloneInstall(t);
  const profile = await readFile(place.profile);
  const custom = join(place.skills, 'SKILL.md');
  const text = (await readFile(custom, 'utf8')) + '\nKeep my custom instructions.\n';
  await writeFile(custom, text);
  const result = await run(cli, ['start', '--attention-only'], place.env);
  assert.equal(result.code, 0, result.stderr);
  const first = JSON.parse(result.stdout);
  assert.deepEqual(first.client_update, { status: 'scheduled', latest_version: newer });
  assert.equal(first.me.principal.id, 'agt_fixture');
  assert.deepEqual(first.inbox.items, []);
  assert.equal(first.coordination.client.update_guidance, undefined);
  await until(
    async () =>
      (await readFile(cli)).equals(state.files['/openrelay.mjs']) &&
      (await readFile(join(place.directory, 'SKILL.md'), 'utf8')).includes(marker) &&
      !(await readdir(place.directory)).includes('openrelay.mjs.update.lock'),
  );
  assert.equal(state.log.filter((r) => r === 'GET /api/v1/inbox').length, 1);
  assert.deepEqual(await readFile(place.profile), profile);
  assert.equal(await readFile(custom, 'utf8'), text);
  const next = JSON.parse((await run(cli, ['start'], place.env)).stdout);
  assert.equal(next.coordination.client.version, newer);
  assert.equal(next.client_update, undefined);
  assert.deepEqual(downloads(state), ['GET /openrelay-cli.tgz']);
});

test('simultaneous automatic updates download and replace a shared installation once', async (t) => {
  const { state, place, cli } = await standaloneInstall(t);
  const profile = await readFile(place.profile);
  // Keep the winning installer at the download until its peer checks the same lock.
  const gate = Promise.withResolvers();
  state.beforeDownload = () => (downloads(state).length === 1 ? gate.promise : gate.resolve());
  const results = await simultaneous(t)(async () => {
    const clock = `import {mock} from 'node:test'; mock.timers.enable({apis:['Date'],now:${Date.now()}});`;
    try {
      return await run(cli, ['update', '--automatic', newer], {
        ...place.env,
        NODE_OPTIONS: '--import=data:text/javascript,' + encodeURIComponent(clock),
      });
    } finally {
      gate.resolve();
    }
  });
  for (const result of results) assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(results.map((r) => JSON.parse(r.stdout).status).sort(), ['updated', 'updating']);
  assert.deepEqual(downloads(state), ['GET /openrelay-cli.tgz']);
  assert.deepEqual(await readFile(cli), state.files['/openrelay.mjs']);
  assert.deepEqual(await readFile(place.profile), profile);
  assert.deepEqual(await leftovers(place.directory), []);
});

test('automatic updates preserve a reference edited during download and refresh the stock standalone copy', async (t) => {
  const { state, place, cli } = await standaloneInstall(t);
  const reference = join(place.skills, 'references', 'tasks.md');
  const text = (await readFile(reference, 'utf8')) + '\nUse the local review checklist.\n';
  state.beforeDownload = async (path) => {
    if (path === '/openrelay-cli.tgz') await writeFile(reference, text);
  };
  const result = await run(cli, ['update', '--automatic', newer], place.env);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(await readFile(reference, 'utf8'), text);
  assert.equal(JSON.parse(result.stdout).skills_refreshed, 1);
  assert.ok(!(await readFile(join(place.skills, 'SKILL.md'), 'utf8')).includes(marker));
  assert.ok((await readFile(join(place.directory, 'SKILL.md'), 'utf8')).includes(marker));
});

test('automatic updates respect owner policy, the saved profile, and failed checks', async (t) => {
  const { state, place, cli } = await standaloneInstall(t);
  const before = await readFile(cli);
  state.allowed = false;
  const disabled = await run(cli, ['start'], place.env);
  assert.equal(JSON.parse(disabled.stdout).client_update.allowed, false);
  assert.equal((await run(cli, ['update', '--automatic', newer], place.env)).code, 1);
  state.allowed = true;
  assert.equal(
    (await run(cli, ['update', '--automatic', newer], { ...place.env, OPENRELAY_AUTO_UPDATE: '0' }))
      .code,
    1,
  );
  assert.equal(
    (
      await run(cli, ['update', '--automatic', newer], {
        ...place.env,
        OPENRELAY_TOKEN: 'different',
      })
    ).code,
    1,
  );
  assert.equal((await run(cli, ['update', '--automatic', '99.9.0'], place.env)).code, 1);
  const moved = await run(cli, ['update', '--automatic', newer], {
    ...place.env,
    OPENRELAY_UPDATE_TARGET: 'different',
  });
  assert.equal(moved.code, 1);
  assert.match(moved.stderr, /profile changed/);
  assert.deepEqual(downloads(state), []);
  state.files['/openrelay-cli.tgz'] = Buffer.from('damaged');
  const failure = await run(cli, ['update', '--automatic', newer], place.env);
  assert.equal(failure.code, 1);
  assert.match(failure.stderr, /checksum/);
  assert.deepEqual(await readFile(cli), before);
});

test('a successful listener check updates an installed package without a model turn', async (t) => {
  const state = await instance(t),
    place = await home(t, state.url);
  const installed = join(place.root, 'tools');
  await unpack('dist/openrelay-cli.tgz', installed);
  const automationDir = place.profile + '.automation';
  await mkdir(automationDir);
  const runner = join(automationDir, 'runner.json');
  await writeFile(
    runner,
    JSON.stringify({
      argv: [process.execPath, '-e', 'process.exit(1)'],
      cwd: place.root,
      timeout_seconds: 5,
    }),
  );
  await writeFile(
    join(automationDir, 'listener.json'),
    JSON.stringify({ runner_file: runner, manager: 'process', system: false }),
  );
  const cli = join(installed, 'openrelay.mjs');
  const result = await run(cli, ['listen', 'run'], place.env);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).model_started, false);
  await until(
    async () =>
      JSON.parse(await readFile(join(installed, 'package.json'), 'utf8')).version === newer &&
      !(await readdir(installed)).includes('client.mjs.update.lock'),
  );
  assert.deepEqual(downloads(state), ['GET /openrelay-cli.tgz']);
  assert.equal((await run(cli, ['--version'], place.env)).stdout.trim(), newer);
  assert.ok((await readFile(join(place.skills, 'SKILL.md'), 'utf8')).includes(marker));
});

test('an interrupted replacement stays repairable even when the executable already reports the new version', async (t) => {
  const { place, cli } = await standaloneInstall(t);
  const intercept = join(place.root, 'interrupt.mjs');
  await writeFile(
    intercept,
    `
 import fs from 'node:fs/promises';
 import {syncBuiltinESMExports} from 'node:module';
 const rename=fs.rename;
 fs.rename=async(from,to)=>{
   await rename(from,to);
   if(String(from).includes('.openrelay-update-')&&to===await fs.realpath(process.env.TEST_INSTALLED_ENTRY))
       process.kill(process.pid,'SIGKILL');
 };
 syncBuiltinESMExports();`,
  );
  const child = spawn(process.execPath, ['--import', intercept, cli, 'update'], {
    env: { ...place.env, TEST_INSTALLED_ENTRY: cli },
    stdio: 'ignore',
  });
  const [code, signal] = await once(child, 'close');
  assert.equal(signal, 'SIGKILL', 'updater exit ' + code);
  assert.equal((await run(cli, ['--version'], place.env)).stdout.trim(), newer);
  const check = await run(cli, ['update', '--check'], place.env);
  assert.equal(JSON.parse(check.stdout).status, 'update_available');
  assert.equal(JSON.parse(await readFile(cli + '.update.pending', 'utf8')).version, newer);
  const repaired = await run(cli, ['update'], place.env);
  assert.equal(repaired.code, 0, repaired.stderr);
  assert.equal(JSON.parse(repaired.stdout).status, 'updated');
  await assert.rejects(stat(cli + '.update.pending'), { code: 'ENOENT' });
  assert.equal(
    JSON.parse((await run(cli, ['update', '--check'], place.env)).stdout).status,
    'current',
  );
});
