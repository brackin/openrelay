// @ts-check
// Frontend build: esbuild bundles for index, manage, agents and mcp-connect pages and the help pages.
// Emits self-contained entries with content-hashed stylesheets so stale browser caches never mix.
import { build } from 'esbuild';
import { brotliCompress, gzipSync } from 'node:zlib';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { documentationPages } from './documentation.mjs';

/** @typedef {{filename: string, contents: Uint8Array, url: string}} Asset */
const pages = ['index.html', 'manage.html', 'agents.html', 'mcp-connect.html'];
const brotli = promisify(brotliCompress);
/** @param {Uint8Array} contents */
const digest = (contents) => createHash('sha256').update(contents).digest('hex').slice(0, 12);
// Disposable browser fixtures copy the entry sources. npm dependencies stay in the repo.
const nodeModules = fileURLToPath(new URL('../../node_modules', import.meta.url));

// Icons keep their names, so their links carry a content version: a browser that cached an old
// favicon (Chrome keeps one per address) fetches the new one as soon as it changes.
/** @param {string} publicPath @param {Set<string>} present */
async function iconVersions(publicPath, present) {
  const versions = new Map();
  for (const name of ['icon.svg', 'icon-180.png'])
    if (present.has(name)) versions.set('/' + name, digest(await readFile(join(publicPath, name))));
  return versions;
}
/** @param {string} html @param {Map<string,string>} versions */
const versionIconLinks = (html, versions) =>
  html.replace(
    /(<link\b[^>]*\bhref=")(\/(?:icon\.svg|icon-180\.png))(?:\?v=[a-f0-9]+)?"/g,
    (link, start, path) => (versions.has(path) ? `${start}${path}?v=${versions.get(path)}"` : link),
  );

/** @param {string} root @param {string} source */
async function compileAsset(root, source) {
  const script = source.endsWith('.js');
  // Stylesheet entries use ordinary @imports. Preserve the cascade, CSS fallbacks
  // and absolute URLs for public assets. Only scripts shorten local identifiers.
  const result = await build({
    absWorkingDir: resolve(root),
    entryPoints: [(script ? 'web' : 'web/styles') + source],
    nodePaths: [nodeModules],
    bundle: true,
    write: false,
    charset: 'utf8',
    ...(script
      ? {
          format: 'esm',
          platform: 'browser',
          target: 'es2022',
          legalComments: 'none',
          minify: true,
          keepNames: true,
          banner: {
            js: "if ('serviceWorker' in navigator && isSecureContext) navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' }).catch(() => {});",
          },
        }
      : {
          external: ['/*.svg', '/*.woff2', '/*.png'],
          minifyWhitespace: true,
          legalComments: 'inline',
        }),
  });
  return result.outputFiles[0].contents;
}

/** @param {string} generated @param {Asset[]} outputs */
async function writeAssets(generated, outputs) {
  await mkdir(generated, { recursive: true });
  const expected = new Set(outputs.map((output) => output.filename));
  for (const file of await readdir(generated)) {
    if (
      /^[a-z0-9-]+\.[a-f0-9]{12}\.(?:js|css)(?:\.(?:br|gz))?$/.test(file) &&
      !expected.has(file.replace(/\.(?:br|gz)$/, ''))
    )
      await rm(join(generated, file));
  }
  // Start the largest immutable bundles first. Two writers bound Brotli memory even on large pools.
  const pending = outputs.sort((a, b) => b.contents.length - a.contents.length).values();
  async function writeBundles() {
    for (const { filename, contents } of pending) {
      const path = join(generated, filename);
      await writeFile(path, contents);
      // Smaller deflate blocks help the mixed JS and emoji catalog.
      await writeFile(path + '.gz', gzipSync(contents, { level: 9, memLevel: 6 }));
      await writeFile(path + '.br', await brotli(contents));
    }
  }
  // A retry must never race a write from a failed build.
  const results = await Promise.allSettled([writeBundles(), writeBundles()]);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}

/** @param {string} html @param {(source:string)=>Promise<string>} asset */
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
  /** @type {Map<string,Asset>} */
  const outputs = new Map();
  /** @type {Map<string,string>} */
  const documents = new Map();
  /** @param {string} source */
  async function asset(source) {
    const cached = outputs.get(source);
    if (cached) return cached.url;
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
