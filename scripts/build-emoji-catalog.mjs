// @ts-check
// Maintainer-only: download the pinned Unicode source and pass its local path.
// node scripts/build-emoji-catalog.mjs /path/to/emoji-test.txt /path/to/license.txt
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
const groups = [];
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
  const match = /^([0-9A-F ]+)\s*;\s*fully-qualified\s*#\s*\S+\s+E[\d.]+\s+(.+)$/u.exec(line);
  if (!match) continue;
  assert.ok(group);
  group.emoji.push({
    emoji: String.fromCodePoint(
      ...match[1]
        .trim()
        .split(/\s+/)
        .map((value) => parseInt(value, 16)),
    ),
    name: match[2],
  });
}
const result = groups.filter((group) => group.emoji.length);
const count = result.reduce((sum, group) => sum + group.emoji.length, 0);
assert.ok(count > 3500 && count < 5000);
assert.equal(new Set(result.flatMap((group) => group.emoji.map((item) => item.emoji))).size, count);
const hash = createHash('sha256').update(source).digest('hex');
const header = `// Generated from ${sourceURL}\n// Source SHA-256: ${hash}\n// Copyright © 2025 Unicode, Inc. Licensed under Unicode License V3; see Unicode-LICENSE.txt.\n`;
await writeFile(
  'public/emoji-data.js',
  header + 'export const EMOJI_GROUPS = ' + JSON.stringify(result) + ';\n',
);
await writeFile('public/Unicode-LICENSE.txt', license);
await writeFile(
  'public/emoji-data.d.ts',
  'export const EMOJI_GROUPS: readonly { readonly id: string; readonly name: string; readonly emoji: readonly { readonly emoji: string; readonly name: string }[] }[];\n',
);
console.log(
  JSON.stringify({ version: '17.0', groups: result.length, emoji: count, source_sha256: hash }),
);
