// @ts-check
// Icon build: renders browser, app, Apple, maskable and badge artwork from web/openrelay-mark.svg.
// The mark must keep a 0 0 24 24 viewBox. Each cell is class="lit" (bright), "half" or "dim"
// (faint); in the app's logo each tier moves its own way, and each cell keeps its own rhythm.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const PAPER = '#ffffff';
// In the app the cells flicker on uneven rhythms that never line up, so the mark never repeats in
// an obvious order: bright cells dip, half-lit cells swell and faint cells now and then glint.
// Each cell starts part-way through its rhythm; at rest every cell shows its level in the still mark.
const MOTION =
  '<style>.lit,.half,.dim{animation:2s ease-in-out infinite both}' +
  '.lit{animation-name:openrelay-dip}.half{animation-name:openrelay-swell}.dim{animation-name:openrelay-glint}' +
  '@keyframes openrelay-dip{0%,100%{fill-opacity:1}50%{fill-opacity:.4}}' +
  '@keyframes openrelay-swell{0%,60%,100%{fill-opacity:.5}80%{fill-opacity:.9}}' +
  '@keyframes openrelay-glint{0%,80%,100%{fill-opacity:.16}90%{fill-opacity:.5}}' +
  '@media (prefers-reduced-motion:reduce){.lit,.half,.dim{animation:none}}</style>';
// Seconds per cell, in the source's order within each tier: [duration, how far in it starts].
const RHYTHM = {
  lit: [
    [2.2, 0.4],
    [3.1, 0.25],
    [3.4, 1.7],
  ],
  half: [
    [4.1, 1.2],
    [4.7, 3],
  ],
  dim: [
    [5.3, 2.4],
    [6.1, 0.8],
    [5.7, 4.1],
    [6.7, 1.9],
  ],
};

// One editable mark supplies browser, installed-app and notification artwork. The favicon and
// PNGs are still; only app-icon.svg, which the pages show, moves. Web and regular app artwork are
// transparent; Apple and maskable exports sit on white; the badge is white + alpha.
export async function buildIcons(root = process.cwd()) {
  const source = await readFile(join(root, 'web/openrelay-mark.svg'), 'utf8');
  const match = source.match(/<svg\b[^>]*viewBox="0 0 24 24"[^>]*>([\s\S]*?)<\/svg>\s*$/);
  if (!match) throw new Error('OpenRelay mark must use a 0 0 24 24 SVG viewBox.');
  const glyph = match[1].trim();
  const seen = { lit: 0, half: 0, dim: 0 };
  const moving = glyph.replace(/class="(lit|half|dim)"/g, (_, name) => {
    const tier = /** @type {keyof typeof RHYTHM} */ (name);
    const [duration, start] = RHYTHM[tier][seen[tier]++];
    return `class="${tier}" style="animation-duration:${duration}s;animation-delay:-${start}s"`;
  });
  /** @param {string} art @param {number} size @param {number} offset */
  const mark = (art, size, offset) =>
    `<g transform="translate(${offset} ${offset}) scale(${size / 24})">${art}</g>`;
  // The grid fills the source box. On the 64 tile a 56 mark puts every cell on whole pixels at
  // 16px (4px cells, 1px gaps); the white Apple and maskable tiles inset it so their masks clip nothing.
  const tile = ({ art = glyph, size = 56, opaque = false, motion = '' } = {}) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" aria-label="Relay">${motion}${opaque ? `<rect width="64" height="64" fill="${PAPER}"/>` : ''}${mark(art, size, (64 - size) / 2)}</svg>\n`;
  const icon = tile(),
    appIcon = tile({ art: moving, motion: MOTION }),
    square = tile({ size: 40, opaque: true }),
    maskable = tile({ size: 36, opaque: true });
  const badge = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-2 -2 28 28">${glyph.replace(/fill="#[0-9a-f]{3,6}"/gi, 'fill="#fff"')}</svg>`;
  const directory = join(root, 'public');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'icon.svg'), icon);
  await writeFile(join(directory, 'app-icon.svg'), appIcon);
  const files = ['icon.svg', 'app-icon.svg'];
  for (const [name, size, svg] of /** @type {const} */ ([
    ['icon-180.png', 180, square],
    ['icon-192.png', 192, icon],
    ['icon-512.png', 512, icon],
    ['icon-maskable-512.png', 512, maskable],
    ['notification-badge.png', 96, badge],
  ])) {
    await sharp(Buffer.from(svg))
      .resize(size, size)
      .png({ compressionLevel: 9 })
      .toFile(join(directory, name));
    files.push(name);
  }
  return files;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = await buildIcons();
  console.log(`Generated ${files.length} OpenRelay icons from web/openrelay-mark.svg.`);
}
