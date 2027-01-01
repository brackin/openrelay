// The systemd listener on an emulated Linux host. The CLI runs as a child process with a preload
// that makes process.platform read 'linux', makes the disposable HOME the account's own home
// and redirects /etc/systemd/system into the fixture. systemctl is a stub on PATH that records
// every call, so no real service manager is touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, readdir, mkdir, rm, stat, symlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { join, resolve, dirname } from 'node:path';
import { tmpdir, userInfo } from 'node:os';
import { systemdEnv } from '../../../scripts/listener/units.mjs';
import { hermesWorkspace } from '../../../scripts/listener/recipes.mjs';

const cli = resolve('cli/openrelay.mjs');
const preload =
  'data:text/javascript,' +
  encodeURIComponent(`
import { syncBuiltinESMExports } from 'node:module';
import fsp from 'node:fs/promises';
import os from 'node:os';
Object.defineProperty(process, 'platform', { value: 'linux', configurable: true, enumerable: true });
if (!process.env.FIXTURE_FOREIGN_HOME) {
  const userInfo = os.userInfo;
  os.userInfo = (...args) => ({ ...userInfo(...args), homedir: process.env.HOME });
}
const prefix = '/etc/systemd/system', target = process.env.FIXTURE_SYSTEM_UNITS;
const redirect = (path) =>
  typeof path === 'string' && (path === prefix || path.startsWith(prefix + '/'))
    ? target + path.slice(prefix.length)
    : path;
for (const name of ['mkdir', 'writeFile', 'rm', 'readFile', 'stat', 'open']) {
  const original = fsp[name];
  fsp[name] = (path, ...rest) => original(redirect(path), ...rest);
}
syncBuiltinESMExports();
`);
// Records "args" per call; FIXTURE_SYSTEMCTL maps a verb to { code, out } (default: success,
// "active" for is-active and "enabled" for is-enabled).
const stub = `#!${process.execPath}
const { appendFileSync, readFileSync, existsSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(process.env.FIXTURE_SYSTEMCTL_LOG, args.join(' ') + '\\n');
const verb = args.find((a) => a !== '--user');
let rules = {};
try { rules = JSON.parse(readFileSync(process.env.FIXTURE_SYSTEMCTL, 'utf8')); } catch {}
const rule = rules[verb] || {};
const unlocked = rule.until_linger && process.env.FIXTURE_LINGER_FLAG && existsSync(process.env.FIXTURE_LINGER_FLAG);
const code = unlocked ? 0 : (rule.code ?? 0);
const out = unlocked ? '' : (rule.out ?? (verb === 'is-active' ? 'active' : verb === 'is-enabled' ? 'enabled' : ''));
if (out) process.stdout.write(out + '\\n');
process.exit(code);
`;
const loginctlStub = `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(process.env.FIXTURE_LOGINCTL_LOG, args.join(' ') + '\\n');
const verb = args[0];
let rules = {};
try { rules = JSON.parse(readFileSync(process.env.FIXTURE_LOGINCTL, 'utf8')); } catch {}
const rule = rules[verb] || {};
const code = rule.code ?? 0;
if (verb === 'enable-linger' && code === 0 && process.env.FIXTURE_LINGER_FLAG)
  writeFileSync(process.env.FIXTURE_LINGER_FLAG, 'yes\\n');
if (verb === 'show-user') {
  const out = rule.out ?? 'yes';
  if (out && code === 0) process.stdout.write(out + '\\n');
} else if (rule.out) {
  process.stdout.write(rule.out + '\\n');
}
process.exit(code);
`;

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'apc-systemd-')),
    profile = join(root, 'p.json'),
    state = profile + '.automation',
    bin = join(root, 'bin'),
    systemUnits = join(root, 'etc-systemd-system'),
    userUnits = join(root, '.config', 'systemd', 'user');
  assert.doesNotMatch(root + cli + process.execPath, /["\\%$\s]/, 'paths need no unit quoting');
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/v1/me' && req.headers.authorization === 'Bearer private-fixture')
      return res.end(
        JSON.stringify({ principal: { id: 'agt_fixture', name: 'Dots', kind: 'agent' } }),
      );
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    await rm(root, { recursive: true, force: true });
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  await writeFile(
    profile,
    JSON.stringify({ url, principal_id: 'agt_fixture', token: 'private-fixture' }),
    { mode: 0o600 },
  );
  await mkdir(bin);
  await writeFile(join(bin, 'systemctl'), stub, { mode: 0o700 });
  await writeFile(join(bin, 'loginctl'), loginctlStub, { mode: 0o700 });
  const recipe = join(root, 'runner.json');
  await writeFile(
    recipe,
    JSON.stringify({ argv: [process.execPath, join(root, 'runner.mjs')], cwd: root }),
  );
  const log = join(root, 'systemctl.log'),
    rules = join(root, 'systemctl.json'),
    loginctlLog = join(root, 'loginctl.log'),
    loginctlRules = join(root, 'loginctl.json'),
    lingerFlag = join(root, 'linger.enabled');
  const env = {
    HOME: root,
    PATH: bin + ':' + dirname(process.execPath) + ':/usr/bin:/bin',
    OPENRELAY_CONFIG: profile,
    OPENRELAY_EVENT_STREAM: '0',
    CODEX_HOME: '/codex%home',
    CLAUDE_CONFIG_DIR: '/claude-home',
    HERMES_HOME: '/hermes home',
    XDG_CONFIG_HOME: '/xdg%home',
    OPENCLAW_STATE_DIR: '/openclaw state',
    FIXTURE_SYSTEMCTL_LOG: log,
    FIXTURE_SYSTEMCTL: rules,
    FIXTURE_LOGINCTL_LOG: loginctlLog,
    FIXTURE_LOGINCTL: loginctlRules,
    FIXTURE_LINGER_FLAG: lingerFlag,
    FIXTURE_SYSTEM_UNITS: systemUnits,
  };
  /** Runs the CLI and returns its parsed output, or its error text. */
  const run = (args, extra = {}, entry = cli) =>
    new Promise((done, fail) => {
      const child = spawn(process.execPath, ['--import', preload, entry, ...args], {
        env: { ...env, ...extra },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '',
        err = '';
      child.stdout.on('data', (c) => (out += c));
      child.stderr.on('data', (c) => (err += c));
      child.on('error', fail);
      child.on('close', (code) =>
        done(code === 0 ? { code, json: JSON.parse(out) } : { code, error: err.trim() }),
      );
    });
  // Returns the systemctl calls since the previous read.
  let seen = 0,
    seenLogin = 0;
  const calls = async () => {
    const lines = existsSync(log) ? (await readFile(log, 'utf8')).split('\n').slice(0, -1) : [];
    const recent = lines.slice(seen);
    seen = lines.length;
    return recent;
  };
  const loginctlCalls = async () => {
    const lines = existsSync(loginctlLog)
      ? (await readFile(loginctlLog, 'utf8')).split('\n').slice(0, -1)
      : [];
    const recent = lines.slice(seenLogin);
    seenLogin = lines.length;
    return recent;
  };
  const systemctl = (value) => writeFile(rules, JSON.stringify(value));
  const loginctl = (value) => writeFile(loginctlRules, JSON.stringify(value));
  const unit = 'openrelay-' + createHash('sha256').update(profile).digest('hex').slice(0, 16);
  return {
    root,
    profile,
    state,
    recipe,
    env,
    run,
    calls,
    loginctlCalls,
    systemctl,
    loginctl,
    unit,
    userUnits,
    systemUnits,
  };
}

// The exact unit files an install writes for this fixture.
function expectedUnits(f, { system, seconds }) {
  const q = (value) => '"' + value.replaceAll('%', '%%') + '"';
  const path = join(f.state, 'bin') + ':' + dirname(cli) + ':' + f.env.PATH;
  const environment = [
    'Environment=' + q('OPENRELAY_CONFIG=' + f.profile),
    'Environment=' + q('HOME=' + f.root),
    'Environment=' + q('PATH=' + path),
    'Environment=' + q('CODEX_HOME=/codex%home'),
    'Environment=' + q('CLAUDE_CONFIG_DIR=/claude-home'),
    'Environment=' + q('HERMES_HOME=/hermes home'),
    'Environment=' + q('XDG_CONFIG_HOME=/xdg%home'),
    'Environment=' + q('OPENCLAW_STATE_DIR=/openclaw state'),
    'Environment=' + q('OPENRELAY_EVENT_STREAM=0'),
  ];
  const exec = (verb) => 'ExecStart=' + [process.execPath, cli, 'listen', verb].map(q).join(' ');
  return {
    [f.unit + '.service']: [
      '[Unit]',
      'Description=OpenRelay mailbox listener',
      '[Service]',
      'Type=oneshot',
      exec('run'),
      'TimeoutStartSec=420s',
      ...environment,
      '',
    ].join('\n'),
    [f.unit + '-realtime.service']: [
      '[Unit]',
      'Description=OpenRelay mailbox listener',
      'StartLimitIntervalSec=10s',
      'StartLimitBurst=12',
      '[Service]',
      'Type=simple',
      exec('watch'),
      ...environment,
      'Restart=always',
      'RestartSec=1s',
      '[Install]',
      'WantedBy=' + (system ? 'multi-user.target' : 'default.target'),
      '',
    ].join('\n'),
    [f.unit + '.timer']:
      '[Unit]\nDescription=OpenRelay recurring mailbox check\n[Timer]\nOnActiveSec=2s\nOnUnitInactiveSec=' +
      seconds +
      's\nAccuracySec=1s\nUnit=' +
      f.unit +
      '.service\n[Install]\nWantedBy=timers.target\n',
  };
}

async function unitFiles(directory) {
  const out = {};
  if (!existsSync(directory)) return out;
  for (const name of (await readdir(directory)).sort()) {
    const path = join(directory, name);
    out[name] = await readFile(path, 'utf8');
    assert.equal((await stat(path)).mode & 0o777, 0o644 & ~process.umask(), name + ' mode');
  }
  return out;
}

for (const system of [false, true])
  test(
    `systemd ${system ? 'system' : 'user'} units install, report status and remove in order`,
    { timeout: 120000 },
    async (t) => {
      const f = await fixture(t),
        flag = system ? ['--system'] : [],
        user = system ? '' : '--user ',
        directory = system ? f.systemUnits : f.userUnits;
      const { timer, service, watch } = {
        timer: f.unit + '.timer',
        service: f.unit + '.service',
        watch: f.unit + '-realtime.service',
      };
      const installed = await f.run([
        'listen',
        'install',
        '--runner-file',
        f.recipe,
        '--manager',
        'systemd',
        '--every',
        '2h',
        ...flag,
      ]);
      assert.deepEqual(installed, {
        code: 0,
        json: {
          installed: true,
          active: true,
          task_id: timer,
          interval_seconds: 7200,
          receiving_transport: 'periodic',
          profile_id: 'agt_fixture',
          next: 'Use listen status to inspect actual checks and model failures.',
        },
      });
      assert.deepEqual(await f.calls(), [
        user + 'show-environment',
        user + 'daemon-reload',
        user + 'enable ' + timer,
        user + 'restart ' + timer,
        user + 'enable ' + watch,
        user + 'restart ' + watch,
        user + 'is-active ' + timer,
      ]);
      assert.deepEqual(await unitFiles(directory), expectedUnits(f, { system, seconds: 7200 }));
      assert.deepEqual(await unitFiles(system ? f.userUnits : f.systemUnits), {});
      assert.deepEqual(JSON.parse(await readFile(join(f.state, 'listener.json'), 'utf8')), {
        unit_prefix: 'openrelay',
        every_seconds: 7200,
        system,
        manager: 'systemd',
        unit_directory: system ? '/etc/systemd/system' : f.userUnits,
        runner_file: join(f.state, 'runner.json'),
        realtime: true,
        delivery_mode: 'independent',
      });
      assert.equal(
        await readFile(join(f.state, 'bin', 'openrelay'), 'utf8'),
        `#!/bin/sh\nexec '${process.execPath}' '${cli}' "$@"\n`,
      );

      const status = (await f.run(['listen', 'status'])).json;
      assert.deepEqual(await f.calls(), [
        user + 'is-active ' + timer,
        user + 'is-active ' + watch,
        user + 'is-enabled ' + timer,
      ]);
      assert.deepEqual(
        {
          manager: status.manager,
          persistence: status.persistence,
          process: status.process,
          realtime: status.realtime,
          installed: status.installed,
          active: status.active,
          enabled: status.enabled,
          task_id: status.task_id,
          interval_seconds: status.interval_seconds,
        },
        {
          manager: 'systemd',
          persistence: 'service_manager',
          process: null,
          realtime: { active: true },
          installed: true,
          active: true,
          enabled: true,
          task_id: timer,
          interval_seconds: 7200,
        },
      );
      // An inactive timer exits nonzero; status reports it without failing.
      await f.systemctl({ 'is-active': { out: 'inactive', code: 3 } });
      const stopped = (await f.run(['listen', 'status'])).json;
      assert.equal(stopped.active, false);
      assert.equal(stopped.enabled, false);
      assert.equal(stopped.realtime.active, false);
      assert.deepEqual(await f.calls(), [user + 'is-active ' + timer, user + 'is-active ' + watch]);
      await f.systemctl({});

      for (const action of ['start', 'stop', 'restart'])
        assert.deepEqual(await f.run(['listen', action]), {
          code: 1,
          error: 'Use these controls with an installed process listener.',
        });
      assert.deepEqual(await f.run(['listen', 'foreground']), {
        code: 1,
        error: 'Foreground supervising requires --manager process.',
      });
      assert.deepEqual(
        await f.run(['listen', 'install', '--runner-file', f.recipe, '--manager', 'process']),
        { code: 1, error: 'Remove the existing listener before changing its process manager.' },
      );
      assert.deepEqual(
        await f.run([
          'listen',
          'install',
          '--runner-file',
          f.recipe,
          '--manager',
          'systemd',
          ...(system ? [] : ['--system']),
        ]),
        {
          code: 1,
          error: 'Remove the existing listener before changing between user and system units.',
        },
      );
      await f.calls();

      assert.deepEqual(await f.run(['listen', 'remove']), {
        code: 0,
        json: { removed: true },
      });
      assert.deepEqual(await f.calls(), [
        user + 'disable --now ' + watch,
        user + 'disable --now ' + timer,
        user + 'stop ' + service,
        user + 'daemon-reload',
      ]);
      assert.deepEqual(await unitFiles(directory), {});
      assert.equal(existsSync(join(f.state, 'listener.json')), false);
      assert.equal(existsSync(join(f.state, 'runner.json')), true);
      const removed = (await f.run(['listen', 'status'])).json;
      assert.equal(removed.installed, false);
      assert.equal(removed.task_id, null);
      assert.deepEqual(await f.calls(), []);
    },
  );

test('unit command lines keep a $ in the CLI path literal', { timeout: 120000 }, async (t) => {
  const f = await fixture(t);
  const linked = join(f.root, 'relay$HOME.mjs');
  await symlink(cli, linked);
  const args = ['listen', 'install', '--runner-file', f.recipe, '--manager', 'systemd'];
  const installed = await f.run(args, {}, linked);
  assert.equal(installed.code, 0, installed.error);
  const units = await unitFiles(f.userUnits);
  const command = join(f.root, 'relay$$HOME.mjs');
  assert.ok(units[f.unit + '.service'].includes(`"${command}" "listen" "run"`));
  assert.ok(units[f.unit + '-realtime.service'].includes(`"${command}" "listen" "watch"`));
});

test('systemd failures stop install and remove at the failing step with the documented error', async (t) => {
  const f = await fixture(t),
    timer = f.unit + '.timer',
    watch = f.unit + '-realtime.service',
    service = f.unit + '.service';
  const install = (...extra) =>
    f.run(['listen', 'install', '--runner-file', f.recipe, '--manager', 'systemd', ...extra]);
  const hostScheduler = (verb) =>
    'systemd ' + verb + ' failed. Use your host scheduler if no systemd session is available.';

  await f.systemctl({ 'show-environment': { code: 1 } });
  await f.loginctl({ 'enable-linger': { code: 1 } });
  assert.deepEqual(await install(), {
    code: 1,
    error: 'No usable systemd manager. Use --manager process or your runtime native scheduler.',
  });
  assert.deepEqual(await f.calls(), ['--user show-environment']);
  assert.deepEqual(await f.loginctlCalls(), ['enable-linger ' + userInfo().username]);
  assert.deepEqual(await install('--system'), {
    code: 1,
    error: 'No usable systemd manager. Use --manager process or your runtime native scheduler.',
  });
  assert.deepEqual(await f.calls(), ['show-environment']);
  assert.deepEqual(await f.loginctlCalls(), []);
  await f.loginctl({});
  assert.equal(existsSync(join(f.state, 'listener.json')), false);

  // A HOME other than the account's own cannot host user units; no systemctl call is made.
  await f.systemctl({});
  assert.deepEqual(
    await f.run(['listen', 'install', '--runner-file', f.recipe, '--manager', 'systemd'], {
      FIXTURE_FOREIGN_HOME: '1',
    }),
    {
      code: 1,
      error: 'No usable systemd manager. Use --manager process or your runtime native scheduler.',
    },
  );
  assert.deepEqual(await f.calls(), []);

  // The units and settings are written before the reload, so a failed reload leaves an
  // installed (inactive) listener that remove can clean up.
  await f.systemctl({ 'daemon-reload': { code: 1 } });
  assert.deepEqual(await install(), { code: 1, error: hostScheduler('daemon-reload') });
  assert.deepEqual(await f.calls(), ['--user show-environment', '--user daemon-reload']);
  assert.deepEqual(Object.keys(await unitFiles(f.userUnits)), [watch, service, timer].sort());
  assert.equal(existsSync(join(f.state, 'listener.json')), true);

  await f.systemctl({ restart: { code: 1 } });
  assert.deepEqual(await install(), { code: 1, error: hostScheduler('restart') });
  assert.deepEqual(await f.calls(), [
    '--user show-environment',
    '--user daemon-reload',
    '--user enable ' + timer,
    '--user restart ' + timer,
  ]);
  await f.systemctl({ 'is-active': { out: 'activating' } });
  assert.deepEqual(await install(), { code: 1, error: 'Listener timer did not start.' });
  await f.calls();

  await f.systemctl({ disable: { code: 1 } });
  assert.deepEqual(await f.run(['listen', 'remove']), { code: 1, error: hostScheduler('disable') });
  assert.deepEqual(await f.calls(), ['--user disable --now ' + watch]);
  assert.equal(existsSync(join(f.state, 'listener.json')), true);
  await f.systemctl({ stop: { code: 1 } });
  assert.deepEqual(await f.run(['listen', 'remove']), { code: 1, error: hostScheduler('stop') });
  assert.equal(Object.keys(await unitFiles(f.userUnits)).length, 3);
  await f.calls();
  // The units are deleted before the reload, which then fails; settings survive for a retry.
  await f.systemctl({ 'daemon-reload': { code: 1 } });
  assert.deepEqual(await f.run(['listen', 'remove']), {
    code: 1,
    error: hostScheduler('daemon-reload'),
  });
  assert.deepEqual(await unitFiles(f.userUnits), {});
  assert.equal(existsSync(join(f.state, 'listener.json')), true);
  await f.calls();
  await f.systemctl({});
  assert.deepEqual(await f.run(['listen', 'remove']), {
    code: 0,
    json: { removed: true },
  });
  assert.deepEqual(await f.calls(), [
    '--user disable --now ' + watch,
    '--user disable --now ' + timer,
    '--user stop ' + service,
    '--user daemon-reload',
  ]);
  assert.equal(existsSync(join(f.state, 'listener.json')), false);

  // Auto-detection reuses the successful manager probe.
  const auto = await f.run(['listen', 'install', '--runner-file', f.recipe, '--manager', 'auto']);
  assert.equal(auto.json.task_id, timer);
  assert.deepEqual((await f.calls()).slice(0, 2), [
    '--user show-environment',
    '--user daemon-reload',
  ]);
  assert.equal((await f.run(['listen', 'remove'])).code, 0);
});

test(
  'native isolated workspaces survive setup and reinstall until an explicit switch',
  { timeout: 90000 },
  async (t) => {
    const f = await fixture(t);
    const env = {
      OPENRELAY_CODEX_CLI: process.execPath,
      OPENRELAY_SKILL_DIRECTORY: join(f.root, 'skill'),
    };
    const install = (...args) =>
      f.run(['listen', 'install', '--runtime', 'codex', '--manager', 'systemd', ...args], env);
    const recipe = async () => JSON.parse(await readFile(join(f.state, 'runner.json'), 'utf8'));
    const setup = await f.run(['setup', '--isolated-workspace', '--runtime', 'codex'], env);
    assert.equal(setup.code, 0, setup.error);
    assert.equal(setup.json.listener.installed, true);
    const first = await recipe();
    assert.equal(first.isolated_workspace, true);
    assert.equal(dirname(first.cwd), join(f.root, '.openrelay-workspaces'));
    assert.equal((await stat(first.cwd)).mode & 0o777, 0o700);
    assert.deepEqual(await readdir(first.cwd), []);
    assert.equal((await install()).code, 0);
    assert.deepEqual(await recipe(), first);
    const normal = await install('--workspace', f.root);
    assert.equal(normal.code, 0, normal.error);
    assert.equal((await recipe()).cwd, f.root);
    assert.equal((await recipe()).isolated_workspace, undefined);
    const saved = await f.run(['setup', '--runtime', 'codex', '--isolated-workspace'], env);
    assert.equal(saved.code, 0, saved.error);
    assert.equal((await install()).code, 0);
    assert.equal((await recipe()).cwd, f.root);
    assert.equal((await install('--isolated-workspace')).code, 0);
    assert.deepEqual(await recipe(), first);
  },
);

test('invalid install settings, recipes and identities cannot enable user lingering', async (t) => {
  const f = await fixture(t);
  await f.loginctl({ 'show-user': { out: 'no' } });
  const install = (...args) =>
    f.run(['listen', 'install', '--runner-file', f.recipe, '--manager', 'systemd', ...args]);
  assert.match((await install('--every', '1s')).error, /interval from 30s to 24h/);
  const recipe = JSON.parse(await readFile(f.recipe, 'utf8'));
  await writeFile(f.recipe, JSON.stringify({ ...recipe, timeout_seconds: 1 }));
  assert.match((await install()).error, /timeout_seconds/);
  await writeFile(f.recipe, JSON.stringify(recipe));
  const profile = JSON.parse(await readFile(f.profile, 'utf8'));
  await writeFile(f.profile, JSON.stringify({ ...profile, principal_id: 'agt_other' }));
  assert.match((await install()).error, /does not match/);
  assert.equal(existsSync(join(f.state, 'listener.json')), false);
  assert.deepEqual(await f.loginctlCalls(), []);

  await writeFile(f.profile, JSON.stringify(profile));
  assert.equal((await install('--system')).code, 0);
  assert.match((await install()).error, /between user and system units/);
  assert.deepEqual(await f.loginctlCalls(), []);
});

test('Linux install enables user lingering by default and warns if refused', async (t) => {
  const f = await fixture(t);
  const username = userInfo().username;
  // Headless user without a session bus yet: enable-linger starts user@uid.service so auto picks systemd.
  await f.systemctl({ 'show-environment': { code: 1, until_linger: true } });
  const headless = await f.run([
    'listen',
    'install',
    '--runner-file',
    f.recipe,
    '--manager',
    'auto',
  ]);
  assert.equal(headless.code, 0, headless.error);
  assert.equal(headless.json.task_id, f.unit + '.timer');
  assert.deepEqual(await f.loginctlCalls(), ['enable-linger ' + username]);
  assert.equal((await f.run(['listen', 'remove'])).code, 0);

  // Active SSH session with Linger=no: enable-linger is called automatically without warning.
  await f.systemctl({});
  await f.loginctl({ 'show-user': { out: 'no' } });
  const ssh = await f.run(['listen', 'install', '--runner-file', f.recipe, '--manager', 'auto']);
  assert.equal(ssh.code, 0, ssh.error);
  assert.equal(ssh.json.next, 'Use listen status to inspect actual checks and model failures.');
  assert.deepEqual(await f.loginctlCalls(), [
    `show-user ${username} -p Linger --value`,
    'enable-linger ' + username,
  ]);
  assert.equal((await f.run(['listen', 'remove'])).code, 0);

  // Linger=no and enable-linger refused: units still install, with actionable reboot guidance.
  await f.loginctl({ 'show-user': { out: 'no' }, 'enable-linger': { code: 1 } });
  const refused = await f.run([
    'listen',
    'install',
    '--runner-file',
    f.recipe,
    '--manager',
    'auto',
  ]);
  assert.equal(refused.code, 0, refused.error);
  assert.match(refused.json.next, new RegExp(`sudo loginctl enable-linger ${username}`));
  assert.equal((await f.run(['listen', 'remove'])).code, 0);
});

test('systemdEnv discovers user sockets under sudo and non-PAM shells on Linux', async (t) => {
  if (typeof process.getuid !== 'function') return;
  const uid = process.getuid();
  const root = await mkdtemp(join(tmpdir(), 'apc-xdg-'));
  const runtimeDir = join(root, String(uid));
  const bus = join(runtimeDir, 'bus');
  await mkdir(runtimeDir, { mode: 0o700 });
  const sockets = [];
  async function listen(path) {
    const socket = createNetServer();
    await new Promise((ok, fail) => {
      socket.once('error', fail);
      socket.listen(path, ok);
    });
    sockets.push(socket);
  }
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', {
    value: 'linux',
    configurable: true,
    enumerable: true,
  });
  t.after(async () => {
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
    for (const socket of sockets) await new Promise((r) => socket.close(r));
    await rm(root, { recursive: true, force: true });
  });
  const own = { HOME: userInfo().homedir };
  assert.equal(systemdEnv(false, own, root), own);
  // A minimal server can start the user manager without a session D-Bus daemon.
  await mkdir(join(runtimeDir, 'systemd'), { mode: 0o700 });
  const manager = join(runtimeDir, 'systemd', 'private');
  await writeFile(manager, '');
  assert.equal(systemdEnv(false, own, root), own);
  await rm(manager);
  await listen(manager);
  assert.deepEqual(systemdEnv(false, own, root), { ...own, XDG_RUNTIME_DIR: runtimeDir });
  assert.equal(systemdEnv(true, own, root).XDG_RUNTIME_DIR, undefined);
  assert.equal(systemdEnv(false, { HOME: root }, root).XDG_RUNTIME_DIR, undefined);
  await listen(bus);
  const resolved = systemdEnv(false, own, root);
  assert.equal(resolved.XDG_RUNTIME_DIR, runtimeDir);
  assert.equal(resolved.DBUS_SESSION_BUS_ADDRESS, 'unix:path=' + bus);
  // Explicit XDG_RUNTIME_DIR, system units and foreign HOME stay untouched.
  assert.equal(
    systemdEnv(false, { ...own, XDG_RUNTIME_DIR: '/custom' }, root).XDG_RUNTIME_DIR,
    '/custom',
  );
  assert.equal(systemdEnv(true, own, root).XDG_RUNTIME_DIR, undefined);
  assert.equal(systemdEnv(false, { HOME: root }, root).XDG_RUNTIME_DIR, undefined);
});

test('Hermes setup defaults to terminal.cwd from HERMES_HOME/config.yaml unless --workspace overrides it', async (t) => {
  const f = await fixture(t);
  const hermesHome = join(f.root, '.hermes');
  const workspace = join(f.root, 'hermes-workspace');
  const tildeWorkspace = join(f.root, 'tilde-workspace');
  await mkdir(hermesHome, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(tildeWorkspace, { recursive: true });
  await writeFile(
    join(hermesHome, 'config.yaml'),
    `model:\n  provider: vertex\nterminal:\n  backend: local\n  cwd: '${workspace}' # configured workspace\n  timeout: 120\n`,
  );
  assert.equal(await hermesWorkspace({ HOME: f.root, HERMES_HOME: hermesHome }), workspace);
  // Quoted ~/ path expands against HOME; '.' or missing paths fall back to null.
  await writeFile(join(hermesHome, 'config.yaml'), 'terminal:\n  cwd: "~/tilde-workspace"\n');
  assert.equal(await hermesWorkspace({ HOME: f.root, HERMES_HOME: hermesHome }), tildeWorkspace);
  for (const settings of [
    '"terminal":\n  "cwd": "~/tilde-workspace"',
    "'terminal': # terminal settings\n  'cwd': '~/tilde-workspace'",
    'terminal: {cwd: "~/tilde-workspace"}',
    'terminal: {nested: {cwd: "~/hermes-workspace"}, "cwd": "~/tilde-workspace", timeout: 1}',
    'terminal: {\n  backend: local, # comment\n  cwd: "~/tilde-workspace"\n}',
    '{"terminal":{"cwd":"~/tilde-workspace"}}',
    '---\n  terminal: # local\n    {cwd: "~/tilde-workspace"}',
    'defaults:\n  terminal: {cwd: "~/hermes-workspace"}\nterminal: {cwd: "~/tilde-workspace"}',
    '  { "other": 1,\n    "terminal": { "cwd": "~/tilde-workspace" } }',
  ]) {
    await writeFile(join(hermesHome, 'config.yaml'), settings);
    assert.equal(
      await hermesWorkspace({ HOME: f.root, HERMES_HOME: hermesHome }),
      tildeWorkspace,
      settings,
    );
  }
  const special = "task #1, {user's files}";
  await mkdir(join(f.root, special));
  await writeFile(
    join(hermesHome, 'config.yaml'),
    `terminal: {backend: local, cwd: '~/task #1, {user''s files}'} # end`,
  );
  assert.equal(
    await hermesWorkspace({ HOME: f.root, HERMES_HOME: hermesHome }),
    join(f.root, special),
  );
  await writeFile(
    join(hermesHome, 'config.yaml'),
    'terminal: {nested: [ {cwd: "~/hermes-workspace"} ]}\n',
  );
  assert.equal(await hermesWorkspace({ HOME: f.root, HERMES_HOME: hermesHome }), null);
  await writeFile(join(hermesHome, 'config.yaml'), 'terminal:\n  cwd: .\n');
  assert.equal(await hermesWorkspace({ HOME: f.root, HERMES_HOME: hermesHome }), null);
  await writeFile(
    join(hermesHome, 'config.yaml'),
    `terminal:\n  backend: local\n  cwd: ${workspace}\n`,
  );
  const env = {
    HERMES_HOME: hermesHome,
    OPENRELAY_HERMES_CLI: process.execPath,
    OPENRELAY_SKILL_DIRECTORY: join(f.root, 'skill'),
  };
  const installed = await f.run(
    ['listen', 'install', '--runtime', 'hermes', '--manager', 'systemd'],
    env,
  );
  assert.equal(installed.code, 0, installed.error);
  const recipe = JSON.parse(await readFile(join(f.state, 'runner.json'), 'utf8'));
  assert.equal(recipe.cwd, workspace);
  const explicit = await f.run(
    ['listen', 'install', '--runtime', 'hermes', '--workspace', f.root, '--manager', 'systemd'],
    env,
  );
  assert.equal(explicit.code, 0, explicit.error);
  assert.equal(JSON.parse(await readFile(join(f.state, 'runner.json'), 'utf8')).cwd, f.root);
});
