// @ts-check
// Maintainer-only: download the pinned Unicode source and pass its local path.
// node scripts/build/emoji-catalog.mjs /path/to/emoji-test.txt /path/to/license.txt
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
const sourceURL = 'https://www.unicode.org/Public/17.0.0/emoji/emoji-test.txt';
const [sourcePath, licensePath] = process.argv.slice(2);
if (!sourcePath || !licensePath)
  throw new Error('Provide the Unicode17 emoji-test.txt and Unicode license paths.');
const source = await readFile(sourcePath, 'utf8'),
  license = await readFile(licensePath, 'utf8');
assert.match(source, /^# Version: 17\.0$/m);
assert.match(license, /UNICODE LICENSE/);
/** @typedef {{id:string,name:string,emoji:string[]}} EmojiGroup */
/** @type {EmojiGroup[]} */
const groups = [];
const names = [];
/** @type {EmojiGroup | undefined} */
let group;
for (const line of source.split('\n')) {
  if (line.startsWith('# group: ')) {
    const name = line.slice(9).trim();
    group = {
      id: name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/-$/, ''),
      name,
      emoji: [],
    };
    groups.push(group);
  }
  const match = /^[0-9A-F ]+;\s*fully-qualified\s*#\s*(\S+)\s+E[\d.]+\s+(.+)$/u.exec(line);
  if (!match) continue;
  assert.ok(group);
  group.emoji.push(match[1]);
  names.push(match[2]);
}
const result = groups.filter((group) => group.emoji.length);
const count = names.length;
assert.ok(count > 3500 && count < 5000);
assert.equal(new Set(result.flatMap((group) => group.emoji)).size, count);
const hash = createHash('sha256').update(source).digest('hex');
const header = `// Generated from ${sourceURL}\n// Source SHA-256: ${hash}\n// Copyright © 2025 Unicode, Inc. Licensed under Unicode License V3; see Unicode-LICENSE.txt.\n`;
// Fold only complete runs whose five values round-trip exactly. Mixed tones,
// flags, and any future exceptions stay literal and retain their catalog order.
/** @param {string[]} values @param {string[]} tones @param {string} helper */
function series(values, tones, helper) {
  const entries = [];
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (
      value.includes(tones[0]) &&
      tones.every((tone, offset) => values[i + offset] === value.replace(tones[0], tone))
    ) {
      entries.push('...' + helper + '(' + JSON.stringify(value) + ')');
      i += tones.length - 1;
    } else entries.push(JSON.stringify(value));
  }
  return '[' + entries.join(',') + ']';
}

const glyphs = ['🏻', '🏼', '🏽', '🏾', '🏿'];
const labels = ['light', 'medium-light', 'medium', 'medium-dark', 'dark'].map(
  (t) => t + ' skin tone',
);
const catalog = result.map(
  ({ id, name, emoji }) =>
    `{id:${JSON.stringify(id)},name:${JSON.stringify(name)},emoji:${series(emoji, glyphs, 'glyphs')}}`,
);
// Keep the picker labels separate so the server can import just the glyphs.
const output = `${header}const glyphs = value => ${JSON.stringify(glyphs)}.map(t => value.replace("🏻", t));
export const EMOJI_GROUPS = [${catalog.join(',')}];
const labels = value => ${JSON.stringify(labels)}.map(t => value.replace("light skin tone", t));
export const EMOJI_NAMES = /* @__PURE__ */ (() => ${series(names, labels, 'labels')})();
`;
const generated = await import(
  'data:text/javascript;base64,' + Buffer.from(output).toString('base64')
);
assert.deepEqual(generated.EMOJI_GROUPS, result);
assert.deepEqual(generated.EMOJI_NAMES, names);
await writeFile('web/messages/emoji-data.js', output);
await writeFile('public/Unicode-LICENSE.txt', license);
await writeFile(
  'web/messages/emoji-data.d.ts',
  'export const EMOJI_GROUPS: readonly { readonly id: string; readonly name: string; readonly emoji: readonly string[] }[];\nexport const EMOJI_NAMES: readonly string[];\n',
);
console.log(
  JSON.stringify({ version: '17.0', groups: result.length, emoji: count, source_sha256: hash }),
);
