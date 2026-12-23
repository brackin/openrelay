// @ts-check
// Builds the CLI package: esbuild bundles openrelay, client and install to dist/cli.
// Pack OpenRelay and compatibility downloads from the same client and skill.
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { mkdir, readFile, writeFile, copyFile, chmod, rm, cp, rename } from 'node:fs/promises';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { currentPackage, legacy, previous } from '../release-compat.mjs';
import downloadAliases from '../../server/download-aliases.json' with { type: 'json' };

const directory = 'dist/cli';
await rm(directory, { recursive: true, force: true });
await mkdir(directory, { recursive: true });

const entries = [
  ['cli/openrelay.mjs', 'openrelay'],
  ['scripts/agent.mjs', 'client'],
  ['scripts/install.mjs', 'install'],
];
const root = JSON.parse(await readFile('package.json', 'utf8'));
const { version } = root;
const skillHash = createHash('sha256')
  .update(await readFile('skills/openrelay/SKILL.md'))
  .digest('hex');
// Preserve the license even when someone downloads a single file.
const license = await readFile('LICENSE', 'utf8');
const licenseBanner = '/*\n' + license.trimEnd() + '\n*/';
for (const [source, name] of entries) {
  await build({
    entryPoints: [source],
    banner: { js: licenseBanner },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    charset: 'utf8',
    minify: true,
    keepNames: true,
    define: {
      __OPENRELAY_CLIENT_VERSION__: JSON.stringify(version),
      __OPENRELAY_SKILL_HASH__: JSON.stringify(skillHash),
    },
    outfile: `${directory}/${name}.mjs`,
  });
}
await copyFile('skills/openrelay/SKILL.md', directory + '/SKILL.md');
await copyFile('LICENSE', directory + '/LICENSE');
await copyFile('NOTICE', directory + '/NOTICE');
await chmod(directory + '/openrelay.mjs', 0o755);
await cp('skills/openrelay/references', directory + '/references', { recursive: true });

// npm names its output after the manifest. Always publish under a stable download name.
async function pack(cwd, filename) {
  // Use npm's own entry point when launched by npm, including on Windows where npm is a .cmd shim.
  const npm = process.env.npm_execpath;
  const args = ['pack', '--json', '--pack-destination', resolve('dist')];
  const result = spawnSync(npm ? process.execPath : 'npm', npm ? [npm, ...args] : args, {
    cwd,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(result.stderr || 'npm pack failed (' + (result.signal ?? result.status) + ').');
  await rename('dist/' + JSON.parse(result.stdout)[0].filename, 'dist/' + filename);
}

async function publish(cwd, archive) {
  await pack(cwd, archive);
  await copyFile('dist/' + archive, 'public/' + archive);
}

const client = {
  name: currentPackage,
  private: true,
  version,
  type: 'module',
  description: 'OpenRelay CLI and coordination skill for a self-hosted workspace.',
  license: root.license,
  engines: root.engines,
  bin: Object.fromEntries(Object.keys(root.bin).map((name) => [name, './openrelay.mjs'])),
  files: ['*.mjs', 'SKILL.md', 'references', 'LICENSE', 'NOTICE'],
};
const manifest = (cwd, data) =>
  writeFile(cwd + '/package.json', JSON.stringify(data, null, 2) + '\n');
await manifest(directory, client);
await publish(directory, 'openrelay-cli.tgz');
await publish('.', 'openrelay-source.tgz');

// Old updaters verify both package identity and file layout. Keep their aliases
// in separate downloads so a fresh install only ships the current layout.
const staging = 'dist/compat';
await rm(staging, { recursive: true, force: true });
const bundled = staging + '/cli';
const source = staging + '/source';
try {
  await cp(directory, bundled, { recursive: true });
  await copyFile(bundled + '/openrelay.mjs', bundled + '/agentpeerchat.mjs');
  for (const file of [...root.files, 'README.md'])
    await cp(file, source + '/' + file, { recursive: true });
  await copyFile('cli/openrelay.mjs', source + '/cli/agentpeerchat.mjs');
  await cp('skills/openrelay', source + '/skills/agentpeerchat', { recursive: true });
  for (const old of [legacy, previous]) {
    const aliases = ['agentpeerchat', ...(old === previous ? ['relay-chat'] : [])];
    const bins = (from, path) => ({
      ...from,
      ...Object.fromEntries(aliases.map((name) => [name, path])),
    });
    await manifest(bundled, {
      ...client,
      name: old.client,
      bin: bins(client.bin, './agentpeerchat.mjs'),
    });
    await publish(bundled, old.prefix + '-cli.tgz');
    await manifest(source, {
      ...root,
      name: old.source,
      bin: bins(root.bin, './cli/agentpeerchat.mjs'),
      files: [...root.files, 'cli/agentpeerchat.mjs', 'skills/agentpeerchat'],
    });
    await publish(source, old.prefix + '-source.tgz');
  }
} finally {
  await rm(staging, { recursive: true, force: true });
}

await copyFile(directory + '/client.mjs', 'public/openrelay.mjs');
await copyFile(directory + '/install.mjs', 'public/install.mjs');
await copyFile('skills/openrelay/SKILL.md', 'public/openrelay-skill.md');
const bridge = await readFile('scripts/runtime.mjs', 'utf8');
await writeFile('public/openrelay-runtime.mjs', bridge.replace('// @ts-check', licenseBanner));

// Keep older filenames in static builds. The packaged server resolves these URLs itself.
for (const [alias, original] of Object.entries(downloadAliases))
  await copyFile('public/' + original, 'public/' + alias);
console.log(`Built OpenRelay CLI ${version}, source and compatibility downloads.`);
