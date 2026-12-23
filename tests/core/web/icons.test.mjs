import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { buildIcons } from '../../../scripts/build/icons.mjs';
import { renderDocumentationPage } from '../../../scripts/build/documentation.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'openrelay-icons-'));
  t.after(() => rm(root, { recursive: true, force: true }));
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
  // The pages' logo is the same mark whose cells flicker on uneven rhythms: bright cells dip,
  // half-lit ones swell and faint ones glint, stilled by reduced motion.
  for (const name of ['openrelay-dip', 'openrelay-swell', 'openrelay-glint'])
    assert.match(app, new RegExp('@keyframes ' + name + '\\{'), name);
  assert.match(
    app,
    /@media \(prefers-reduced-motion:reduce\)\{\.lit,\.half,\.dim\{animation:none\}\}/,
  );
  const rhythms = [
    ...app.matchAll(/style="animation-duration:([\d.]+)s;animation-delay:-([\d.]+)s"/g),
  ].map((match) => [+match[1], +match[2]]);
  assert.equal(rhythms.length, 9, 'every cell moves');
  assert.equal(new Set(rhythms.map(([duration]) => duration)).size, 9, 'no two cells keep time');
  assert.ok(
    rhythms.every(([duration, start]) => duration >= 2 && duration <= 7 && start < duration),
    JSON.stringify(rhythms),
  );
  assert.equal(
    app
      .replace(/<style>[\s\S]*?<\/style>/, '')
      .replace(/ style="animation-duration:[\d.]+s;animation-delay:-[\d.]+s"/g, ''),
    svg,
  );
  // An image's own styles can't see reduced motion, so the pages show the still mark instead.
  assert.match(
    await readFile(resolve('web/styles/design-system.css'), 'utf8'),
    /@media \(prefers-reduced-motion: reduce\) \{[^@]*img\[src\^=(["'])\/app-icon\.svg\1\] \{\s*content: url\((["'])\/icon\.svg\2\);/,
  );
  for (const size of [16, 24, 32]) {
    const { data } = await sharp(Buffer.from(svg))
      .resize(size, size)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    let lit = 0,
      faint = 0;
    for (let offset = 0; offset < data.length; offset += 4) {
      const alpha = data[offset + 3],
        pixel = offset / 4;
      if (pixel < size || pixel % size === 0)
        assert.equal(
          alpha,
          0,
          'a clear margin, without a tile, surrounds the mark at ' + size + 'px',
        );
      if (!alpha) continue;
      const [red, green, blue] = data.subarray(offset, offset + 3);
      assert.ok(blue - Math.max(red, green) > 80, 'web artwork is Relay blue and violet only');
      if (alpha > 240) lit++;
      else if (alpha > 20 && alpha < 80) faint++;
    }
    assert.ok(lit > size, 'the lit path stays solid at ' + size + 'px');
    assert.ok(faint > size, 'the faint grid stays visible at ' + size + 'px');
  }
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
    assert.equal(
      alpha.reduce((max, value) => Math.max(max, value), 0),
      255,
      name,
    );
    assert.equal(
      alpha.reduce((min, value) => Math.min(min, value), 255),
      opaque ? 255 : 0,
      name,
    );
    if (name === 'notification-badge.png') {
      for (let index = 0; index < data.length; index += 4)
        if (data[index + 3])
          assert.deepEqual(
            [...data.subarray(index, index + 3)],
            [255, 255, 255],
            'badge contains only a monochrome white silhouette',
          );
    } else {
      let bluePixels = 0,
        violetPixels = 0;
      for (let index = 0; index < data.length; index += 4)
        if (data[index + 3]) {
          const [red, green, blue] = data.subarray(index, index + 3);
          assert.ok(red <= blue && green <= blue, name + ' contains only blue and violet on white');
          if (red === 36 && green === 91 && blue === 214) bluePixels++;
          if (red === 91 && green === 63 && blue === 209) violetPixels++;
        }
      assert.ok(bluePixels > 0, name + ' contains the Relay blue cell');
      assert.ok(violetPixels > 0, name + ' contains the violet cell');
    }
    if (name.includes('maskable')) {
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
  const pages = await Promise.all(
    ['index', 'agents', 'manage', 'mcp-connect'].map((name) =>
      readFile(resolve('public', name + '.html'), 'utf8'),
    ),
  );
  pages.push(
    renderDocumentationPage('# Help', {
      source: 'docs/getting-started.en.md',
      title: 'Help',
      output: 'guide.html',
    }),
  );
  // The chat page draws the moving logo as squares (see the next test); the rest show its image.
  for (const html of pages) {
    assert.match(
      html,
      /class="brand-icon"[^>]*>(?:<img src="\/app-icon\.svg" alt=""|<span class="openrelay-logo">)/,
    );
    assert.doesNotMatch(html, /class="brand-icon"[^>]*><svg/);
    assert.match(
      html,
      /rel="apple-touch-icon" sizes="180x180" href="\/icon-180\.png(?:\?v=[a-f0-9]{12})?"/,
    );
  }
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
    assert.ok(html.includes(`href="/icon-180.png?v=${apple}"`), name);
  }
  const manifest = JSON.parse(await readFile(resolve('public/manifest.webmanifest'), 'utf8'));
  assert.equal(
    manifest.icons.find((icon) => icon.src === '/icon-maskable-512.png')?.purpose,
    'maskable',
  );
  assert.ok(
    manifest.icons
      .filter((icon) => icon.purpose !== 'maskable')
      .every((icon) => icon.purpose === 'any'),
  );
});

test('the chat page draws the moving logo as page squares equal to the mark', async (t) => {
  const root = await fixture(t);
  await buildIcons(root);
  const app = await readFile(join(root, 'public/app-icon.svg'), 'utf8'),
    css = await readFile(resolve('web/styles/design-system.css'), 'utf8'),
    page = await readFile(resolve('public/index.html'), 'utf8');
  // The chat page shows the squares everywhere the other pages show app-icon.svg.
  assert.doesNotMatch(page, /app-icon\.svg/);
  assert.equal(page.match(/class="openrelay-logo">(?:<span><\/span>){9}<\/span>/g)?.length, 3);
  const tiers = { lit: 'openrelay-dip', half: 'openrelay-swell', dim: 'openrelay-glint' };
  const fromMark = [
    ...app.matchAll(
      /<rect class="(lit|half|dim)" style="animation-duration:([\d.]+)s;animation-delay:(-[\d.]+)s"(?: x="([\d.]+)")?(?: y="([\d.]+)")?[^>]*fill="(#[0-9a-f]{6})"/g,
    ),
  ]
    .map(([, tier, duration, delay, x = '0', y = '0', fill]) => ({
      cell: Math.round(+y / 8.571) * 3 + Math.round(+x / 8.571) + 1,
      tier: tiers[/** @type {keyof typeof tiers} */ (tier)],
      fill,
      duration: +duration,
      delay: +delay,
    }))
    .sort((a, b) => a.cell - b.cell);
  const animation = (cell) =>
    [3, 4, 8].includes(cell)
      ? 'openrelay-dip'
      : [5, 9].includes(cell)
        ? 'openrelay-swell'
        : 'openrelay-glint';
  assert.match(
    css,
    /\.openrelay-logo > :is\(:nth-child\(3\), :nth-child\(4\), :nth-child\(8\)\) \{\s*opacity: 1;\s*animation-name: openrelay-dip;/,
  );
  assert.match(
    css,
    /\.openrelay-logo > :is\(:nth-child\(5\), :nth-child\(9\)\) \{\s*opacity: 0\.5;\s*animation-name: openrelay-swell;/,
  );
  const fromCss = [
    ...css.matchAll(
      /\.openrelay-logo > :nth-child\((\d)\) \{\s*background: (#[0-9a-f]{6});\s*animation-duration: ([\d.]+)s;\s*animation-delay: (-[\d.]+)s;/g,
    ),
  ].map(([, cell, fill, duration, delay]) => ({
    cell: +cell,
    tier: animation(+cell),
    fill,
    duration: +duration,
    delay: +delay,
  }));
  assert.deepEqual(fromCss, fromMark);
});
