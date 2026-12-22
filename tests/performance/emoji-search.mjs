// Expose only the picker lookup in a disposable bundle, leaving the app module private.
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
const src = await readFile('public/message-reactions.js', 'utf8');
const bundled = await build({
  stdin: {
    contents: src + '\nexport {emojiChoices};',
    loader: 'js',
    resolveDir: resolve('public'),
  },
  write: false,
  bundle: true,
  platform: 'node',
  format: 'esm',
  logLevel: 'silent',
});
const { emojiChoices } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].contents).toString('base64')
);
for (let pass = 0; pass < 5; pass++) {
  const start = performance.now();
  let n = 0;
  for (let i = 0; i < 20; i++)
    for (const q of ['s', 'sm', 'smi', 'smil', 'smile', '👋', 'abc'])
      n += emojiChoices(q, 'popular').length;
  console.log(JSON.stringify({ matches: n, queries: 140, ms: performance.now() - start }));
}
