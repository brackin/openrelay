import { test } from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDirectory } from '../../helpers/temp-directory.mjs';

test('browser entry hashes include dependencies, keep rebuilds stable and remove obsolete generated files', async (t) => {
  const { buildFrontend } = await import('../../../scripts/build/frontend.mjs');
  const directory = await tempDirectory(t, 'apc-frontend-build-');
  await mkdir(join(directory, 'public'), { recursive: true });
  await mkdir(join(directory, 'web', 'styles'), { recursive: true });
  for (const name of ['index', 'manage', 'agents', 'mcp-connect', 'guide'])
    await writeFile(
      join(directory, 'public', name + '.html'),
      '<link rel="stylesheet" href="/design-system.css"><script ' +
        (name === 'guide' ? 'defer' : 'type="module"') +
        ' src="/app.js"></script>',
    );
  await writeFile(
    join(directory, 'web', 'app.js'),
    "import {value} from './dependency.js';import {Lexer} from 'marked';document.title=Lexer.lex(value)[0].text;",
  );
  await writeFile(join(directory, 'web', 'dependency.js'), "export const value='first';");
  await writeFile(
    join(directory, 'web', 'styles', 'design-system.css'),
    "@import './first.css';body{color:blue}",
  );
  await writeFile(
    join(directory, 'web', 'styles', 'first.css'),
    'body{color:green;background:url(/icon.svg)}',
  );
  const first = await buildFrontend(directory),
    html = await readFile(join(directory, 'public', 'index.html'), 'utf8');
  const asset = (extension) =>
    join(
      directory,
      'public',
      first.find((file) => file.endsWith(extension)),
    );
  const stylesheet = asset('.css');
  const css = await readFile(stylesheet, 'utf8');
  assert.match(css, /green.*icon\.svg.*blue/s);
  assert.doesNotMatch(css, /@import/);
  assert.match(html, /src="\/assets\/app\.[a-f0-9]{12}\.js"/);
  assert.match(html, /data-source="\/app.js"/);
  const guide = await readFile(join(directory, 'public', 'guide.html'), 'utf8');
  assert.match(guide, /type="module".*src="\/assets\/app\./);
  assert.match(guide, /href="\/assets\/design-system\.[a-f0-9]{12}\.css"/);
  const entry = asset('.js'),
    bundle = await readFile(entry, 'utf8');
  assert.doesNotMatch(bundle, /\bimport\s+(?:["'{*]|\()/);
  assert.match(bundle, /serviceWorker\.register/);
  for (const file of first) {
    const path = join(directory, 'public', file);
    const source = await readFile(path);
    assert.deepEqual(gunzipSync(await readFile(path + '.gz')), source);
    assert.deepEqual(brotliDecompressSync(await readFile(path + '.br')), source);
  }
  // A failed stylesheet must not leave the script writer racing the next build.
  const compressed = await readFile(entry + '.br');
  await rm(entry + '.br');
  await rm(stylesheet);
  await mkdir(stylesheet);
  await assert.rejects(buildFrontend(directory), { path: stylesheet });
  assert.deepEqual(await readFile(entry + '.br'), compressed);
  await rm(stylesheet, { recursive: true });
  assert.deepEqual(await buildFrontend(directory), first);
  assert.equal(await readFile(stylesheet, 'utf8'), css);
  await writeFile(join(directory, 'web', 'dependency.js'), "export const value='second';");
  const second = await buildFrontend(directory);
  assert.notDeepEqual(second, first);
  for (const suffix of ['', '.gz', '.br'])
    await assert.rejects(readFile(entry + suffix), { code: 'ENOENT' });
  assert.equal(
    (await readFile(join(directory, 'web', 'app.js'), 'utf8')).includes('dependency.js'),
    true,
    'editable source remains intact',
  );
});

test('every app surface defines the design tokens its styles require', async () => {
  for (const page of ['index', 'agents', 'manage', 'mcp-connect', 'guide']) {
    const html = await readFile(`public/${page}.html`, 'utf8');
    const styles = [...html.matchAll(/href="(\/assets\/[^"]+\.css)"/g)];
    assert.ok(styles.length, page + ' must link its built stylesheets');
    assert.equal(styles.length, [...html.matchAll(/data-source="\/[^"]+\.css"/g)].length, page);
    const css = (
      await Promise.all(styles.map(([, href]) => readFile('public' + href, 'utf8')))
    ).join('\n');
    const defined = new Set([...css.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1]));
    const required = new Set([...css.matchAll(/var\((--[\w-]+)\s*\)/g)].map((match) => match[1]));
    assert.deepEqual(
      [...required].filter((name) => !defined.has(name)),
      [],
      page + ' has unresolved design tokens',
    );
  }
});
