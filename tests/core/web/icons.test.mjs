import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { buildIcons } from '../../../scripts/build/icons.mjs';

async function fixture(t) {
  const root = await tempDirectory(t, 'openrelay-icons-');
  await mkdir(join(root, 'web'));
  await writeFile(
    join(root, 'web/openrelay-mark.svg'),
    await readFile(resolve('web/openrelay-mark.svg')),
  );
  return root;
}

test('icon exports retain the canonical mark at app, Apple and notification sizes', async (t) => {
  const root = await fixture(t);
  await buildIcons(root);
  const svg = await readFile(join(root, 'public/icon.svg'), 'utf8'),
    app = await readFile(join(root, 'public/app-icon.svg'), 'utf8');
  assert.match(svg, /viewBox="0 0 64 64"/);
  for (const color of ['#245bd6', '#5b3fd1']) assert.ok(svg.includes(color), color);
  assert.doesNotMatch(svg, /<style|animation/, 'the favicon stays still');
  assert.match(
    app,
    /@media \(prefers-reduced-motion:reduce\)\{\.lit,\.half,\.dim\{animation:none\}\}/,
  );
  assert.equal(
    app
      .replace(/<style>[\s\S]*?<\/style>/, '')
      .replace(/ style="animation-duration:[\d.]+s;animation-delay:-[\d.]+s"/g, ''),
    svg,
  );
  // An image's own styles can't see reduced motion, so the pages show the still mark instead.
  assert.match(
    await readFile(resolve('web/styles/ds-loaders.css'), 'utf8'),
    /@media \(prefers-reduced-motion: reduce\) \{[^@]*img\[src\^=(["'])\/app-icon\.svg\1\] \{\s*content: url\((["'])\/icon\.svg\2\);/,
  );
  for (const [name, size, opaque] of [
    ['icon-180.png', 180, true],
    ['icon-192.png', 192, false],
    ['icon-512.png', 512, false],
    ['icon-maskable-512.png', 512, true],
    ['notification-badge.png', 96, false],
  ]) {
    const { data, info } = await sharp(join(root, 'public', name))
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    assert.equal(info.width, size, name);
    assert.equal(info.height, size, name);
    const alpha = data.filter((_, index) => index % 4 === 3);
    assert.ok(alpha.includes(255), name);
    assert.ok(opaque ? alpha.every((a) => a === 255) : alpha.includes(0), name);
    if (name === 'notification-badge.png') {
      for (let index = 0; index < data.length; index += 4)
        if (data[index + 3])
          assert.deepEqual(
            [...data.subarray(index, index + 3)],
            [255, 255, 255],
            'badge contains only a monochrome white silhouette',
          );
    }
    if (name.includes('maskable')) {
      assert.ok(
        data.some((value, index) => index % 4 === 0 && value <= 250),
        'nonblank maskable icon',
      );
      for (let index = 0; index < data.length; index += 4) {
        if (data[index] > 250) continue;
        const pixel = index / 4,
          x = (pixel % size) + 0.5,
          y = Math.floor(pixel / size) + 0.5;
        assert.ok(
          Math.hypot(x - size / 2, y - size / 2) <= size * 0.4,
          'maskable mark remains inside the safe circle',
        );
      }
    }
  }
});

test('icon builds are deterministic and every exported size follows source changes', async (t) => {
  const root = await fixture(t),
    files = await buildIcons(root);
  const before = await Promise.all(files.map((name) => readFile(join(root, 'public', name))));
  await buildIcons(root);
  for (const [index, name] of files.entries())
    assert.deepEqual(await readFile(join(root, 'public', name)), before[index], name);
  const path = join(root, 'web/openrelay-mark.svg'),
    source = await readFile(path, 'utf8');
  await writeFile(
    path,
    source.replace(/(<svg\b[^>]*>)([\s\S]*)(<\/svg>)/, '$1<g transform="translate(.5 0)">$2</g>$3'),
  );
  await buildIcons(root);
  for (const [index, name] of files.entries())
    assert.notDeepEqual(await readFile(join(root, 'public', name)), before[index], name);
});

test('app and documentation headers share the icon and expose Apple and maskable variants', async () => {
  // Built pages version the favicon and Apple icon by content, so browsers drop a cached old icon.
  const version = async (name) =>
    createHash('sha256')
      .update(await readFile(resolve('public', name)))
      .digest('hex')
      .slice(0, 12);
  const favicon = await version('icon.svg'),
    apple = await version('icon-180.png');
  for (const name of ['index', 'agents', 'manage', 'mcp-connect', 'guide']) {
    const html = await readFile(resolve('public', name + '.html'), 'utf8');
    assert.ok(html.includes(`rel="icon" href="/icon.svg?v=${favicon}"`), name);
    assert.ok(
      html.includes(`rel="apple-touch-icon" sizes="180x180" href="/icon-180.png?v=${apple}"`),
      name,
    );
  }
  const manifest = JSON.parse(await readFile(resolve('public/manifest.webmanifest'), 'utf8'));
  for (const [src, purpose] of [
    ['/icon-maskable-512.png', 'maskable'],
    ['/icon-192.png', 'any'],
    ['/icon-512.png', 'any'],
  ])
    assert.equal(manifest.icons.find((icon) => icon.src === src)?.purpose, purpose, src);
});
