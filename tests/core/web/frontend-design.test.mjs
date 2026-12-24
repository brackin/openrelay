import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

async function readStylesheet(file, seen = new Set()) {
  if (seen.has(file)) return '';
  seen.add(file);
  const text = await readFile(new URL('../../../web/styles/' + file, import.meta.url), 'utf8');
  const imported = await Promise.all(
    [...text.matchAll(/@import\s+['"]\.\/([^'"]+\.css)['"]\s*;/g)].map(([, child]) =>
      readStylesheet(child, seen),
    ),
  );
  return [...imported, text].join('\n');
}

test('every app surface defines the design tokens its styles require', async () => {
  for (const page of ['index', 'agents', 'manage', 'mcp-connect', 'guide']) {
    const html = await readFile(
      new URL('../../../public/' + page + '.html', import.meta.url),
      'utf8',
    );
    const sources = [...html.matchAll(/data-source="\/([^"<>]+\.css)"/g)].map((match) => match[1]);
    assert.ok(sources.length, page + ' must declare its editable stylesheet sources');
    const seen = new Set();
    const css = (await Promise.all(sources.map((source) => readStylesheet(source, seen)))).join(
      '\n',
    );
    const defined = new Set([...css.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1]));
    const required = new Set([...css.matchAll(/var\((--[\w-]+)\s*\)/g)].map((match) => match[1]));
    assert.deepEqual(
      [...required].filter((name) => !defined.has(name)),
      [],
      page + ' has unresolved design tokens',
    );
  }
});
