// @ts-check
// Builds the CLI package: bundle the client and installer to dist/cli.
// Pack OpenRelay and compatibility downloads from the same client and skill.
import { createHash } from 'node:crypto';
import { globSync } from 'node:fs';
import { build } from 'esbuild';
import { mkdir, readFile, writeFile, copyFile, rm, cp, rename } from 'node:fs/promises';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { currentPackage, legacy, previous } from '../update/release-compat.mjs';
const directory = 'dist/cli';
await rm(directory, { recursive: true, force: true });
await mkdir(directory, { recursive: true });

const entries = [
  ['cli/openrelay.mjs', 'client'],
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
// One module graph for the launcher and client. A direct download has no package or skill.
await writeFile(
  directory + '/openrelay.mjs',
  "#!/usr/bin/env node\nimport './client.mjs?launcher';\n",
  { mode: 0o755 },
);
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
  for (const file of globSync([...root.files, 'README.md']))
    await cp(file, source + '/' + file, { recursive: true });
  // Old npm bin links point at this filename even after an in-place upgrade.
  for (const folder of [bundled, source + '/cli'])
    await writeFile(
      folder + '/agentpeerchat.mjs',
      "#!/usr/bin/env node\nimport './openrelay.mjs';\n",
      { mode: 0o755 },
    );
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

// Remove generated copies from older builds so an in-place rebuild and a clean
// checkout serve the same files. The server maps saved links to the originals.
for (const file of globSync([
  'public/agent{peerchat,gram,penpal}{.mjs,-skill.md}',
  'public/agent{gram,penpal}-cli.tgz',
  'public/agent-coordination-skill.md',
  'public/{openrelay,agentpeerchat,agentgram,agentpenpal}-runtime.mjs',
]))
  await rm(file);
await copyFile(directory + '/client.mjs', 'public/openrelay.mjs');
await copyFile(directory + '/install.mjs', 'public/install.mjs');
await copyFile('skills/openrelay/SKILL.md', 'public/openrelay-skill.md');
console.log(`Built OpenRelay CLI ${version}, source and compatibility downloads.`);
