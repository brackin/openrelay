// @ts-check
// Builds the CLI package: bundle the client and installer to dist/cli,
// and pack openrelay-cli.tgz and openrelay-source.tgz from the same client and skill.
import { hash } from 'node:crypto';
import { build } from 'esbuild';
import { mkdir, readFile, readdir, writeFile, copyFile, rm, cp, rename } from 'node:fs/promises';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
const directory = 'dist/cli';
await rm(directory, { recursive: true, force: true });
await mkdir(directory, { recursive: true });

const entries = [
  ['cli/openrelay.mjs', 'client'],
  ['scripts/install.mjs', 'install'],
];
const root = JSON.parse(await readFile('package.json', 'utf8'));
const { version } = root;
// A standalone client has no separate stock skill to compare against at update time.
const references = (await readdir('skills/openrelay/references')).filter((name) =>
  name.endsWith('.md'),
);
/** @type {Record<string, string>} */
const skillHashes = {};
for (const file of ['SKILL.md', ...references.sort().map((name) => 'references/' + name)])
  skillHashes[file] = hash('sha256', await readFile('skills/openrelay/' + file));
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
      __OPENRELAY_SKILL_HASHES__: JSON.stringify(skillHashes),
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
/** @param {string} cwd @param {string} filename */
async function publish(cwd, filename) {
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
  await copyFile('dist/' + filename, 'public/' + filename);
}

const client = {
  name: 'openrelay-cli',
  private: true,
  version,
  type: 'module',
  description: 'OpenRelay CLI and coordination skill for a self-hosted workspace.',
  license: root.license,
  engines: root.engines,
  bin: Object.fromEntries(Object.keys(root.bin).map((name) => [name, './openrelay.mjs'])),
  files: ['*.mjs', 'SKILL.md', 'references', 'LICENSE', 'NOTICE'],
};
await writeFile(directory + '/package.json', JSON.stringify(client, null, 2) + '\n');
await publish(directory, 'openrelay-cli.tgz');
await publish('.', 'openrelay-source.tgz');

await copyFile(directory + '/client.mjs', 'public/openrelay.mjs');
await copyFile(directory + '/install.mjs', 'public/install.mjs');
await copyFile('skills/openrelay/SKILL.md', 'public/openrelay-skill.md');
console.log(`Built OpenRelay CLI ${version} and source archive.`);
