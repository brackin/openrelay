import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('browser entry hashes include dependencies, keep rebuilds stable and remove obsolete generated files', async (t) => {
  const { buildFrontend } = await import('../../../scripts/build/frontend.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'apc-frontend-build-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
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
  await writeFile(join(directory, 'web', 'styles', 'design-system.css'), 'body{color:blue}');
  const first = await buildFrontend(directory),
    html = await readFile(join(directory, 'public', 'index.html'), 'utf8');
  assert.match(html, /src="\/assets\/app\.[a-f0-9]{12}\.js"/);
  assert.match(html, /data-source="\/app.js"/);
  assert.match(
    await readFile(join(directory, 'public', 'guide.html'), 'utf8'),
    /type="module".*src="\/assets\/app\./,
  );
  assert.match(
    await readFile(join(directory, 'public', 'guide.html'), 'utf8'),
    /href="\/assets\/design-system\.[a-f0-9]{12}\.css"/,
  );
  const entry = first.find((path) => path.endsWith('.js')),
    bundle = await readFile(join(directory, 'public', entry), 'utf8');
  assert.doesNotMatch(bundle, /\bimport\s+(?:["'{*]|\()/);
  assert.match(bundle, /serviceWorker\.register/);
  for (const file of first) {
    const path = join(directory, 'public', file);
    assert.deepEqual(gunzipSync(await readFile(path + '.gz')), await readFile(path));
  }
  assert.deepEqual(await buildFrontend(directory), first);
  await writeFile(join(directory, 'web', 'dependency.js'), "export const value='second';");
  const second = await buildFrontend(directory);
  assert.notDeepEqual(second, first);
  await assert.rejects(readFile(join(directory, 'public', entry + '.gz')), { code: 'ENOENT' });
  await assert.rejects(readFile(join(directory, 'public', entry)), { code: 'ENOENT' });
  assert.equal(
    (await readFile(join(directory, 'web', 'app.js'), 'utf8')).includes('dependency.js'),
    true,
    'editable source remains intact',
  );
});
