// @ts-check
// openrelay update, and the client_update notice that other commands add when the instance
// serves a newer CLI. The instance names its CLI release in every API response header, so the
// notice costs a request only when this CLI is outdated. update downloads only from the saved
// instance and checks every download against the release's sha256; files.mjs reads the
// archives and replaces this installation's own files after node --check.
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { compareVersions, version as validVersion } from './version.mjs';
import { route } from '../shared/routes.mjs';
import { advertisedCliVersion, instanceAddress } from '../shared/transport.mjs';
import {
  detectRuntime,
  installSkill,
  recordedSkillDirectories,
  skillDirectory,
} from '../commands/onboarding.mjs';
import { readState } from '../shared/private-state.mjs';
import { locked } from '../listener/context.mjs';
import { verifyAutomaticUpdate, managedSkills } from './auto-update.mjs';
import { restartListener } from '../listener/automation.mjs';
import { checkedBytes, download, packageFiles, replace, stage } from './files.mjs';
import { checkedRelease, changesSince, belowMinimum } from './manifest.mjs';
/** @import {Release} from './manifest.mjs' */
const PACKAGE_NAME = 'openrelay-cli';
const SOURCE_NAME = 'openrelay';
const command = 'openrelay update';
const ownerOff = 'Agent self-updates are off in Settings. Keep using the installed CLI.';
/**
 * @typedef {(target: import('../shared/routes.mjs').Target, options?: object) => Promise<any>} Request
 */
/**
 * The next step for an outdated CLI.
 * @param {boolean | null} allowed
 * @param {boolean | null} required
 */
const nextStep = (allowed, required) =>
  allowed === false
    ? ownerOff
    : (required
        ? 'This CLI still offers commands the server has removed. '
        : 'A newer CLI is available. ') +
      'Run openrelay update with this same executable and profile; it keeps your identity, profile and receiving setup.';

/**
 * client_update for an outdated CLI, or null when the instance advertised no newer release.
 * @param {{ request: Request, current: string | null }} options
 */
export async function clientUpdateNotice({ request, current }) {
  const latest = advertisedCliVersion();
  if (!latest || compareVersions(current, latest) !== -1) return null;
  // A slow release server must not consume the wake's entire request budget.
  // Keep the advertised version but never schedule an update without permission.
  const release = await readRelease(request, AbortSignal.timeout(1000)).catch(() => null);
  const required = release ? belowMinimum(release, current) : null;
  const allowed = release?.allowed ?? null;
  return {
    current_version: current,
    latest_version: release?.version ?? latest,
    required,
    allowed,
    command,
    changes: release ? changesSince(release, current) : [],
    next: nextStep(allowed, required),
  };
}

/** @param {string} path */
const exists = (path) =>
  access(path).then(
    () => true,
    () => false,
  );
/** @param {string} path */
const optionalJSON = (path) => readState(path).catch(() => null);
/**
 * Which installation runs this command, and the root its archive's files replace.
 * @param {string} entry The running client file.
 * @param {string} distribution
 */
async function installation(entry, distribution) {
  const file = await realpath(entry);
  const source = distribution === 'source';
  const root = source ? dirname(dirname(file)) : dirname(file);
  const name = (await optionalJSON(join(root, 'package.json')))?.name;
  if (source) {
    const blocked = (await exists(join(root, '.git')))
      ? 'This CLI runs from a Git checkout. Update it with git (for example git pull) and rerun doctor; update replaces only installed copies.'
      : name !== SOURCE_NAME
        ? 'The source installation’s package.json was not found beside this client; follow the installation guide to update it.'
        : null;
    return { kind: /** @type {const} */ ('source'), file, root, blocked };
  }
  if (basename(file) === 'client.mjs' && name === PACKAGE_NAME)
    return { kind: /** @type {const} */ ('package'), file, root, blocked: null };
  return { kind: /** @type {const} */ ('standalone'), file, root, blocked: null };
}

const wrong = () =>
  new Error(
    'The downloaded release does not match the instance’s description. Nothing was changed.',
  );
/** @typedef {Awaited<ReturnType<typeof installation>>} Installation
 * @typedef {Map<string,{bytes:Buffer,mode?:number}>} Targets */
/** @param {Installation} install @param {Release} release
 * @param {{origin: string, needSkill: boolean}} options */
async function releaseArchive(install, release, { origin, needSkill }) {
  if (install.kind === 'standalone' && !needSkill) return null;
  const [expected, artifact] =
    install.kind === 'source'
      ? [SOURCE_NAME, release.artifacts.source]
      : [PACKAGE_NAME, release.artifacts.package];
  if (!artifact) throw wrong();
  const files = packageFiles(await download(origin, artifact));
  const manifest = JSON.parse(files.get('package.json')?.bytes.toString('utf8') ?? 'null');
  if (manifest?.name !== expected || manifest.version !== release.version) throw wrong();
  return files;
}
/** @param {Installation} install @param {Release} release
 * @param {{origin: string, files: Awaited<ReturnType<typeof releaseArchive>>}} options */
async function standaloneFiles(install, release, { origin, files }) {
  /** @type {Targets} */ const targets = new Map();
  // The package's client.mjs is the standalone payload. Its openrelay.mjs is only a launcher.
  const artifact = release.artifacts.standalone;
  const bytes = files
    ? checkedBytes(artifact, files.get('client.mjs')?.bytes)
    : await download(origin, artifact);
  if (!bytes.includes(JSON.stringify(release.version))) throw wrong();
  targets.set(install.file, { bytes });
  // A copy that install.mjs made keeps its version metadata beside it.
  const metadata = join(install.root, 'openrelay-client.json');
  if (await exists(metadata))
    targets.set(metadata, {
      bytes: Buffer.from(JSON.stringify({ version: release.version }) + '\n'),
    });
  return targets;
}
/**
 * The files this installation receives, by absolute path, and the skill (SKILL.md and
 * references/) the release carries. Package and source archives must name this release.
 * `needSkill` asks a standalone update for the package archive, which carries the skill.
 * @param {Installation} install
 * @param {Release} release
 * @param {{ origin: string, needSkill: boolean }} options
 */
async function releaseFiles(install, release, options) {
  const standalone = install.kind === 'standalone';
  const files = await releaseArchive(install, release, options);
  /** @type {Targets} */
  const targets = standalone
    ? await standaloneFiles(install, release, { origin: options.origin, files })
    : new Map();
  /** @type {Map<string, Buffer>} */
  const skill = new Map();
  if (!files) return { targets, skill };
  const skillPrefix = install.kind === 'source' ? 'skills/openrelay/' : '';
  for (const [path, file] of files) {
    if (path === skillPrefix + 'SKILL.md' || path.startsWith(skillPrefix + 'references/'))
      skill.set(path.slice(skillPrefix.length), file.bytes);
    if (!standalone) targets.set(join(install.root, path), file);
  }
  if (!skill.has('SKILL.md')) throw wrong();
  return { targets, skill };
}

/** @param {string} directory */
async function hasOpenRelaySkill(directory) {
  try {
    const text = await readFile(join(directory, 'SKILL.md'), 'utf8');
    return /^---\r?\n(?:[^\n]*\n)*?name:\s*openrelay\s*\r?\n/.test(text.slice(0, 2000));
  } catch {
    return false;
  }
}
/**
 * The openrelay skill copies the CLI installed: setup's and skill --install's recorded
 * directories, the runtime's default skill directory, and a SKILL.md beside a standalone file.
 * @param {{ profile: string | undefined, env: NodeJS.ProcessEnv, install: Installation }} options
 */
async function installedSkills({ profile, env, install }) {
  const candidates = [];
  if (profile) {
    const onboarding = await optionalJSON(profile + '.onboarding.json');
    if (typeof onboarding?.skill_directory === 'string')
      candidates.push(onboarding.skill_directory);
    candidates.push(...(await recordedSkillDirectories(profile)));
  }
  candidates.push(skillDirectory({ env, runtime: await detectRuntime(env) }));
  if (install.kind === 'standalone') candidates.push(install.root);
  const found = [];
  for (const directory of new Set(candidates.map((path) => resolve(path))))
    if (await hasOpenRelaySkill(directory)) found.push(directory);
  return found;
}
/**
 * Writes the release's skill to a private temporary folder and installs it into each directory.
 * @param {Map<string, Buffer>} skill
 * @param {string[]} directories
 * @param {{env: NodeJS.ProcessEnv, automatic?: boolean}} options
 */
async function refreshSkills(skill, directories, { env, automatic }) {
  if (!directories.length) return 0;
  const folder = await mkdtemp(join(tmpdir(), 'openrelay-skill-'));
  try {
    for (const [path, bytes] of skill) {
      await mkdir(dirname(join(folder, path)), { recursive: true });
      await writeFile(join(folder, path), bytes);
    }
    // The host may have edited its copy while we downloaded and staged the release.
    const targets = automatic ? await managedSkills(directories) : directories;
    for (const target of targets)
      await installSkill({ source: join(folder, 'SKILL.md'), target, env });
    return targets.length;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** @param {any} me @param {string|undefined} principalId */
function identityCheck(me, principalId) {
  const id = me?.principal?.id;
  return {
    ok: Boolean(id) && (!principalId || id === principalId),
    principal_id: typeof id === 'string' ? id : null,
  };
}
/**
 * Runs the updated executable's me and doctor with the same profile.
 * @param {{ executable: string, env: NodeJS.ProcessEnv, principalId: string | undefined, expected: string }} options
 */
function followUp({ executable, env, principalId, expected }) {
  const childEnv = { ...env };
  for (const name of [
    'OPENRELAY_BUNDLED_DIRECTORY',
    'OPENRELAY_BUNDLED_CLIENT',
    'OPENRELAY_EXECUTABLE',
  ])
    delete childEnv[name];
  const run = (/** @type {string} */ name) => {
    const result = spawnSync(process.execPath, [executable, name], {
      env: childEnv,
      encoding: 'utf8',
      timeout: 120000,
    });
    try {
      return JSON.parse(result.stdout);
    } catch {
      return null;
    }
  };
  const me = run('me'),
    report = run('doctor');
  const installed = validVersion(report?.client?.version);
  return {
    version: { ok: installed === expected, version: installed },
    me: identityCheck(me, principalId),
    doctor: {
      ok: report?.ok === true,
      state: typeof report?.state === 'string' ? report.state : null,
    },
  };
}

/**
 * The saved instance's address: update never downloads from anywhere else.
 * @param {string} instance
 * @param {string | undefined} savedUrl
 */
function savedOrigin(instance, savedUrl) {
  const origin = instance.replace(/\/+$/, '');
  const address = URL.parse(origin);
  if (!savedUrl || !address || !instanceAddress(address) || savedUrl.replace(/\/+$/, '') !== origin)
    throw new Error(
      'update downloads only from the instance saved in your private profile. Select that profile (OPENRELAY_CONFIG or --profile) without an OPENRELAY_URL override.',
    );
  return origin;
}
/**
 * The instance's release, or a clear refusal from an instance that does not describe one.
 * @param {Request} request
 * @param {AbortSignal} [signal] Only routine notices have a shorter deadline.
 */
async function readRelease(request, signal) {
  try {
    return checkedRelease(await request(route('read_client_release'), { signal }));
  } catch (error) {
    if (error.status === 404)
      throw new Error(
        'This instance does not describe its CLI release yet. Follow /references/installation.md#update-an-existing-client to update by hand.',
      );
    throw error;
  }
}
/**
 * Runs `work` to its end even if this process is asked to stop. Stopping between replacing the
 * files and restarting the listener would leave the agent offline.
 * @template T
 * @param {() => Promise<T>} work
 */
async function finishing(work) {
  const signals = /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP']);
  const ignore = () => {};
  for (const name of signals) process.on(name, ignore);
  try {
    return await work();
  } finally {
    for (const name of signals) process.off(name, ignore);
  }
}
/**
 * Downloads and checks everything, then replaces the files, refreshes the installed skills,
 * restarts a running listener and runs the follow-up checks.
 * @param {Installation} install
 * @param {Release} release
 * @param {{ origin: string, executable: string, principalId: string | undefined, env: NodeJS.ProcessEnv, automatic?:boolean }} options
 */
async function applyUpdate(install, release, { origin, executable, principalId, env, automatic }) {
  let skills = await installedSkills({ profile: env.OPENRELAY_CONFIG, env, install });
  if (automatic) skills = await managedSkills(skills);
  const { targets, skill } = await releaseFiles(install, release, {
    origin,
    needSkill: skills.length > 0,
  });
  // Write the version-bearing file last. A killed update must stay visible
  // even when the installed executable already reports the new version.
  const last = install.kind === 'source' ? join(install.root, 'package.json') : install.file;
  const entry = targets.get(last);
  if (!entry) throw wrong();
  targets.delete(last);
  targets.set(last, entry);
  const staged = await stage(targets, install.file);
  const applied = await finishing(async () => {
    await replace(staged, { path: install.file + '.update.pending', version: release.version });
    return {
      files_replaced: targets.size,
      skills_refreshed: await refreshSkills(skill, skills, { env, automatic }).catch(() => null),
      // A listener can be running the very turn that requested this update.
      listener: automatic
        ? { restarted: false }
        : await restartListener({ cli: executable, env }).catch((error) => ({
            restarted: false,
            error: error.message,
          })),
    };
  });
  return {
    ...applied,
    checks: followUp({ executable, env, principalId, expected: release.version }),
  };
}

/** Source releases carry the version in package.json, bundles in the executable itself.
 * @param {Installation} install */
async function installedVersion(install) {
  if (install.kind === 'source') {
    const manifest = await optionalJSON(join(install.root, 'package.json'));
    return manifest?.name === SOURCE_NAME ? validVersion(manifest.version) : null;
  }
  const disk = spawnSync(process.execPath, [install.file, '--version'], {
    encoding: 'utf8',
    timeout: 10000,
  });
  return disk.status === 0 ? disk.stdout.trim() : null;
}

/** @param {string|null} current @param {Release} release @param {string} distribution */
function updateReport(current, release, distribution) {
  const comparison = compareVersions(current, release.version);
  const newer = comparison === null ? current === null : comparison === -1;
  const required = belowMinimum(release, current);
  const changes = newer ? changesSince(release, current) : [];
  return {
    status: newer ? 'update_available' : 'current',
    current_version: current,
    latest_version: release.version,
    required,
    distribution,
    allowed: release.allowed,
    command,
    changes,
  };
}
/** @typedef {{ request: Request, current: string | null, distribution: string, entry: string, executable: string, instance: string, savedUrl: string | undefined, principalId: string | undefined, env?: NodeJS.ProcessEnv, automatic?:boolean, automaticVersion?:string }} UpdateOptions */
/** @param {string[]} args @param {UpdateOptions} options */
async function updatePlan(args, options) {
  const { request, current } = options;
  if (args.length > 1 || (args.length === 1 && args[0] !== '--check'))
    throw new Error('Use update or update --check.');
  const origin = savedOrigin(options.instance, options.savedUrl);
  const install = await installation(options.entry, options.distribution);
  if (options.automatic) await verifyAutomaticUpdate(options, install.kind);
  const release = await readRelease(request);
  if (options.automatic && release.version !== options.automaticVersion)
    throw new Error('The advertised release changed. Retry on the next check.');
  const report = updateReport(current, release, install.kind);
  const pending = await optionalJSON(install.file + '.update.pending');
  if (pending?.version === release.version && current === release.version) {
    report.status = 'update_available';
    report.changes = [
      {
        version: release.version,
        changes: [
          'An interrupted installation needs repair. Run openrelay update to reapply the verified files.',
        ],
      },
    ];
  }
  return { install, release, origin, report };
}
/** Doctor can report optional setup problems even after a successful update.
 * @param {ReturnType<typeof followUp>} checks */
function passedChecks(checks) {
  return checks.version.ok && checks.me.ok;
}
/**
 * update [--check].
 * @param {string[]} args
 * @param {UpdateOptions} options
 */
export async function updateCommand(args, options) {
  const { current, executable } = options;
  const { install, release, origin, report } = await updatePlan(args, options);
  const { required, changes } = report;
  if (report.status === 'current')
    return { ...report, next: 'This CLI is current. Nothing was changed.' };
  if (args[0] === '--check')
    return { ...report, next: install.blocked ?? nextStep(release.allowed, required) };
  if (release.allowed !== true) throw new Error(ownerOff);
  if (install.blocked) throw new Error(install.blocked);
  const applied = await locked(install.file + '.update.lock', async () => {
    // Another worker can have replaced this executable since Node loaded it.
    if (!current || (await installedVersion(install)) !== current)
      throw new Error('The installed CLI changed. Check the current version before retrying.');
    if (current === release.version && !(await exists(install.file + '.update.pending')))
      throw new Error('Another process completed the repair. Check the current version.');
    return applyUpdate(install, release, { ...options, origin, env: options.env ?? process.env });
  });
  if ('skipped' in applied)
    return {
      ...report,
      status: 'updating',
      next: 'Another process is updating this installation.',
    };
  const ok = passedChecks(applied.checks);
  if (!ok) process.exitCode = 1;
  return {
    status: ok ? 'updated' : 'needs_attention',
    from_version: current,
    to_version: release.version,
    distribution: install.kind,
    executable: basename(executable),
    ...applied,
    changes,
    next: ok
      ? 'Updated. Your identity, profile and receiving setup are unchanged. Read changes for what is new, and refresh your host’s MCP tool list separately if you also use MCP.'
      : 'The files were replaced, but a follow-up check failed. Run doctor with this executable and profile, and tell your owner what it reports.',
  };
}
