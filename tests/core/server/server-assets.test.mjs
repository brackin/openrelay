import { test } from 'node:test';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { mkdir, open, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { nativeServer } from '../../helpers/native-server.mjs';
import {
  documentationDownloads,
  renderMarkdownDownload,
} from '../../../scripts/build/documentation.mjs';

test('native hosting serves maintained skill references and strictly named assets without exposing arbitrary nested files', async (t) => {
  const directory = await tempDirectory(t, 'openrelay-assets-');
  const assets = join(directory, 'public');
  await mkdir(join(assets, 'assets', 'nested'), { recursive: true });
  await mkdir(join(assets, 'references'));
  const references = [];
  for (const [source, output] of documentationDownloads.filter(([, output]) =>
    output.startsWith('references/'),
  )) {
    const body = renderMarkdownDownload(await readFile(source, 'utf8'), source);
    await writeFile(join(assets, output), body);
    references.push([output, body]);
  }
  await writeFile(join(assets, 'references', 'private.md'), 'Blocked fixture content');
  const allowed = [
    ['conversations.012345abcdef.js', 'export const fixture = true;', 'text/javascript'],
    ['design-system.abcdef012345.css', '.fixture { color: blue; }', 'text/css'],
  ];
  for (const [name, value] of allowed) await writeFile(join(assets, 'assets', name), value);
  const blocked = [
    'config.json',
    '.server.env',
    'source.js',
    'source.css',
    'private.012345abcdef.json',
    'source.012345abcdef.js.map',
    'source.012345abcdef.mjs',
    'source.012345abcdef.html',
    'source.012345abcde.js',
    'source.012345abcdef0.js',
    'source.012345ABCDEF.js',
    'Source.012345abcdef.js',
    'source_name.012345abcdef.js',
    'nested/source.012345abcdef.js',
  ];
  for (const name of blocked)
    await writeFile(join(assets, 'assets', name), 'Blocked fixture content');
  await writeFile(
    join(directory, 'private.012345abcdef.js'),
    'Private outside the public directory',
  );
  const { url: base } = await nativeServer(t, { assetsDirectory: assets, autoStart: false });
  for (const [name, value, contentType] of allowed) {
    const response = await fetch(base + '/assets/' + name);
    assert.equal(response.status, 200);
    assert.ok(response.headers.get('content-type').startsWith(contentType));
    // Content-hashed bundles are immutable under their name.
    assert.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(await response.text(), value);
    const head = await fetch(base + '/assets/' + name, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    assert.equal((await fetch(base + '/assets/' + name, { method: 'POST' })).status, 405);
  }
  const [asset, original] = allowed[0];
  const url = base + '/assets/' + asset;
  const gzip = gzipSync(original);
  await writeFile(join(assets, 'assets', asset + '.gz'), gzip);
  const download = (encoding, method = 'GET', headers = {}) =>
    fetch(url, { method, headers: { 'Accept-Encoding': encoding, ...headers } });
  const compressed = await download('deflate, gzip, br');
  assert.equal(compressed.headers.get('content-encoding'), 'gzip');
  assert.equal(compressed.headers.get('vary'), 'Accept-Encoding');
  assert.equal(await compressed.text(), original);
  const tag = compressed.headers.get('etag');
  const cached = await download('GZIP; q=1', 'GET', { 'If-None-Match': tag });
  assert.equal(cached.status, 304);
  assert.equal(cached.headers.get('vary'), 'Accept-Encoding');
  const head = await download('gzip', 'HEAD');
  assert.equal(head.headers.get('etag'), tag);
  assert.equal(head.headers.get('content-length'), String(gzip.length));
  assert.equal(head.headers.get('content-encoding'), 'gzip');
  assert.equal(await head.text(), '');
  // This build has a plain file and gzip, but no Brotli variant yet.
  for (const encoding of ['br, identity;q=0', '*;q=0', 'gzip;q=0, identity;q=0']) {
    const refused = await download(encoding);
    assert.equal(refused.status, 406, encoding);
    assert.equal(refused.headers.get('vary'), 'Accept-Encoding');
    assert.equal(await refused.text(), '');
  }
  const missing = await fetch(base + '/assets/missing.012345abcdef.js', {
    headers: { 'Accept-Encoding': '*;q=0' },
  });
  assert.equal(missing.status, 404);
  for (const encoding of ['identity', 'br', 'gzip;q=0, *;q=1', 'gzip;q=0.3, identity;q=1']) {
    const plain = await download(encoding, 'GET', { 'If-None-Match': tag });
    assert.equal(plain.status, 200);
    assert.equal(plain.headers.get('vary'), 'Accept-Encoding');
    assert.equal(plain.headers.get('content-encoding'), null);
    assert.notEqual(plain.headers.get('etag'), tag);
    assert.equal(await plain.text(), original);
  }
  assert.equal((await fetch(url + '.gz')).status, 404);
  await writeFile(join(assets, 'assets', asset + '.br'), brotliCompressSync(original));
  const br = await download('gzip, BR', 'GET', { 'If-None-Match': tag });
  assert.equal(br.status, 200);
  assert.equal(br.headers.get('content-encoding'), 'br');
  assert.equal(await br.text(), original);
  const brTag = br.headers.get('etag');
  assert.notEqual(brTag, tag);
  assert.equal((await download('br', 'HEAD', { 'If-None-Match': brTag })).status, 304);
  for (const [header, encoding] of [
    ['br;q=0, *;q=1', 'gzip'],
    ['br;q=0.3, gzip;q=0.8', 'gzip'],
    ['br;q=0.8, identity', ''],
    ['gzip;q=0, *;q=1', 'br'],
    ['*;q=0, identity', ''],
    ['*;q=0, gzip', 'gzip'],
  ]) {
    const answer = await download(header, 'HEAD');
    assert.equal(answer.headers.get('content-encoding') ?? '', encoding);
    assert.equal(answer.headers.get('vary'), 'Accept-Encoding');
  }
  assert.equal((await fetch(url + '.br')).status, 404);
  for (const [path, body] of references) {
    const response = await fetch(base + '/' + path);
    assert.equal(response.status, 200, path);
    assert.ok(response.headers.get('content-type').startsWith('text/plain'), path);
    assert.equal(await response.text(), body, path);
    const head = await fetch(base + '/' + path, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
  }
  for (const path of [
    ...blocked.map((name) => '/assets/' + name),
    '/assets/',
    '/assets/nested%2fsource.012345abcdef.js',
    '/assets/..%2fprivate.012345abcdef.js',
    '/assets/%2e%2e/%2e%2e/private.012345abcdef.js',
    '/assets/%252e%252e/private.012345abcdef.js',
    '/assets/../../store.sqlite',
    '/assets/conversations.012345abcdef.js/extra',
    '/references/private.md',
    '/references/messaging.md/extra',
    '/references/..%2fprivate.md',
  ]) {
    const response = await fetch(base + path);
    assert.equal(response.status, 404, path);
    assert.doesNotMatch(await response.text(), /Blocked fixture content|Private outside/);
  }
  const api = await fetch(base + '/api/v1/status');
  assert.equal(api.status, 200);
  assert.equal(api.headers.get('cache-control'), 'no-store');
});

test('unhashed files revalidate with a content ETag and unchanged files cost a 304', async (t) => {
  const directory = await tempDirectory(t, 'apc-native-etag-');
  const assets = join(directory, 'public');
  await mkdir(assets);
  // This content's own tag ends in "-br", independent of any proxy suffix.
  await writeFile(join(assets, 'icon.svg'), '<svg id="icon503465"/>');
  const { url: base } = await nativeServer(t, { assetsDirectory: assets, autoStart: false });
  const url = base + '/icon.svg';
  const first = await fetch(url),
    etag = first.headers.get('etag');
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('cache-control'), 'no-cache');
  assert.match(etag, /^"[A-Za-z0-9_-]{24}-br"$/);
  for (const tag of ['*', etag, 'W/' + etag, etag.slice(0, -1) + '-zstd"', '"other", ' + etag]) {
    const repeat = await fetch(url, { headers: { 'If-None-Match': tag } });
    assert.equal(repeat.status, 304, tag);
    assert.equal(await repeat.text(), '');
    assert.equal(repeat.headers.get('etag'), etag);
  }
  await writeFile(join(assets, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="1"/>');
  const changed = await fetch(url, { headers: { 'If-None-Match': etag } });
  assert.equal(changed.status, 200, 'a changed file is sent again');
  assert.notEqual(changed.headers.get('etag'), etag);
});

test('warm validators skip file contents and notice a same-size replacement with the same mtime', async (t) => {
  const directory = await tempDirectory(t, 'openrelay-validators-');
  const icon = join(directory, 'icon.svg');
  const put = async (path, text) => {
    await writeFile(path, text);
    await utimes(path, 1000, 1000);
  };
  await put(icon, '<svg width="1"/>');
  const { url } = await nativeServer(t, { assetsDirectory: directory, autoStart: false });
  const read = (options) => fetch(url + '/icon.svg', options);
  const handle = await open(icon);
  const reads = t.mock.method(Object.getPrototypeOf(handle), 'readFile');
  await handle.close();
  const first = await read();
  const etag = first.headers.get('etag');
  assert.equal(await first.text(), '<svg width="1"/>');
  const headers = { 'If-None-Match': 'W/' + etag };
  const head = await read({ method: 'HEAD' });
  assert.equal(head.headers.get('etag'), etag);
  assert.equal(head.headers.get('content-length'), first.headers.get('content-length'));
  assert.equal((await read({ headers: { 'If-None-Match': '*' } })).status, 304);
  assert.equal((await read({ headers })).status, 304);
  assert.equal(reads.mock.callCount(), 1);
  await put(icon + '.next', '<svg width="2"/>');
  await rename(icon + '.next', icon);
  const fresh = await read({ headers });
  assert.equal(fresh.status, 200);
  assert.notEqual(fresh.headers.get('etag'), etag);
  assert.equal(await fresh.text(), '<svg width="2"/>');
  await rm(icon);
  assert.equal((await read({ headers: { 'If-None-Match': '*' } })).status, 404);
  assert.equal((await read({ method: 'HEAD' })).status, 404);
});
