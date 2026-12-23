// @ts-check
// Frontend build: esbuild bundles for index, manage, agents and mcp-connect pages and the help pages.
// Emits self-contained entries with content-hashed stylesheets so stale browser caches never mix.
import { build, transform } from 'esbuild';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate, openDatabase } from '../../server/sqlite.mjs';
import { documentationPages } from './documentation.mjs';

const pages = ['index.html', 'manage.html', 'agents.html', 'mcp-connect.html'];
const digest = (contents) => createHash('sha256').update(contents).digest('hex').slice(0, 12);
// Disposable browser fixtures copy web/ and public/, while dependencies stay in the repo.
const nodeModules = fileURLToPath(new URL('../../node_modules', import.meta.url));

// Icons keep their names, so their links carry a content version: a browser that cached an old
// favicon (Chrome keeps one per address) fetches the new one as soon as it changes.
async function iconVersions(publicPath, present) {
  const versions = new Map();
  for (const name of ['icon.svg', 'icon-180.png'])
    if (present.has(name)) versions.set('/' + name, digest(await readFile(join(publicPath, name))));
  return versions;
}
const versionIconLinks = (html, versions) =>
  html.replace(
    /(<link\b[^>]*\bhref=")(\/(?:icon\.svg|icon-180\.png))(?:\?v=[a-f0-9]+)?"/g,
    (link, start, path) => (versions.has(path) ? `${start}${path}?v=${versions.get(path)}"` : link),
  );

// The same migrations initialize both a new workspace and the optional Settings preview.
// Never read a developer's database or include any operator-published instructions.
function workspaceDefaults() {
  const db = openDatabase(':memory:');
  try {
    migrate(db, fileURLToPath(new URL('../../migrations/', import.meta.url)));
    const seed = db
      .prepare('SELECT instructions, hash FROM coordination_revisions WHERE version=1')
      .get();
    if (
      typeof seed?.instructions !== 'string' ||
      createHash('sha256').update(seed.instructions).digest('hex') !== seed.hash
    )
      throw new Error('Check the initial workspace instructions and their stored hash.');
    return seed.instructions;
  } finally {
    db.close();
  }
}

async function compileAsset(root, source) {
  if (source.endsWith('.js')) {
    /** @type {Record<string, string>} */
    const define = {};
    if (source === '/agents.js')
      define.__OPENRELAY_WORKSPACE_DEFAULTS__ = JSON.stringify(workspaceDefaults());
    const result = await build({
      absWorkingDir: resolve(root),
      entryPoints: ['web' + source],
      nodePaths: [nodeModules],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      define,
      target: 'es2022',
      charset: 'utf8',
      legalComments: 'none',
      // Short local identifiers, with function and class names retained for diagnostics.
      minify: true,
      keepNames: true,
      banner: {
        js: "if ('serviceWorker' in navigator && isSecureContext) navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' }).catch(() => {});",
      },
    });
    return result.outputFiles[0].contents;
  }
  const css = await readFile(join(root, 'web', 'styles', source.slice(1)), 'utf8');
  // Leave selectors, rules and browser fallbacks intact.
  const result = await transform(css, {
    loader: 'css',
    charset: 'utf8',
    minifyWhitespace: true,
    legalComments: 'inline',
  });
  return Buffer.from(result.code);
}

async function writeAssets(generated, outputs) {
  await mkdir(generated, { recursive: true });
  const expected = new Set(outputs.map((output) => output.filename));
  for (const file of await readdir(generated)) {
    if (
      /^[a-z0-9-]+\.[a-f0-9]{12}\.(?:js|css)(?:\.gz)?$/.test(file) &&
      !expected.has(file.replace(/\.gz$/, ''))
    )
      await rm(join(generated, file));
  }
  // Only immutable public files have compressed variants. Never compress a response containing session data.
  for (const { filename, contents } of outputs) {
    const path = join(generated, filename);
    await writeFile(path, contents);
    // Compress once at build time. Smaller deflate blocks help the mixed JS and emoji catalog.
    await writeFile(path + '.gz', gzipSync(contents, { level: 9, memLevel: 6 }));
  }
}

async function linkAssets(html, asset) {
  const references = [...html.matchAll(/<(?:script|link)\b[^>]*>/g)].filter(
    ([tag]) =>
      (/<script\b/.test(tag) && /src=/.test(tag)) ||
      (/<link\b/.test(tag) && /rel="stylesheet"/.test(tag)),
  );
  for (const [tag] of references) {
    const attribute = tag.startsWith('<script') ? 'src' : 'href';
    const source =
      /data-source="([^"]+)"/.exec(tag)?.[1] || new RegExp(attribute + '="([^"]+)"').exec(tag)?.[1];
    if (!source) continue;
    const url = await asset(source);
    let replacement = tag.replace(new RegExp(attribute + '="[^"]+"'), `${attribute}="${url}"`);
    if (attribute === 'src' && !/type=/.test(replacement))
      replacement = replacement.replace('<script', '<script type="module"');
    if (!/data-source=/.test(replacement))
      replacement = replacement.replace(/>$/, ` data-source="${source}">`);
    html = html.replace(tag, replacement);
  }
  return html;
}
// Each entry is self-contained and each stylesheet has a content-addressed URL,
// so fresh HTML never mixes with an older cached module graph.
export async function buildFrontend(root = process.cwd()) {
  const publicPath = join(root, 'public'),
    generated = join(publicPath, 'assets');
  const outputs = new Map(),
    documents = new Map();
  async function asset(source) {
    if (outputs.has(source)) return outputs.get(source).url;
    if (!/^\/[a-z0-9-]+\.(?:js|css)$/.test(source))
      throw new Error('Unexpected frontend source: ' + source);
    const contents = await compileAsset(root, source);
    const extension = source.slice(source.lastIndexOf('.')),
      stem = source.slice(1, -extension.length);
    const filename = `${stem}.${digest(contents)}${extension}`,
      url = '/assets/' + filename;
    outputs.set(source, { filename, contents, url });
    return url;
  }
  const present = new Set(await readdir(publicPath));
  const icons = await iconVersions(publicPath, present);
  const allPages = [
    ...pages,
    ...documentationPages.map(([, output]) => output).filter((page) => present.has(page)),
  ];
  for (const page of allPages) {
    const html = await linkAssets(await readFile(join(publicPath, page), 'utf8'), asset);
    documents.set(page, versionIconLinks(html, icons));
  }
  await writeAssets(generated, [...outputs.values()]);
  for (const [page, html] of documents) await writeFile(join(publicPath, page), html);
  return [...outputs.values()]
    .map((output) => output.url)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
