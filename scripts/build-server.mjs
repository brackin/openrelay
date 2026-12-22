// @ts-check
// Node server build: builds docs, icons and browser bundles, then bundles src/index.ts into dist/server/worker.mjs (Node
// 24).
import { build } from 'esbuild';
import './build-docs.mjs';
import { buildIcons } from './build-icons.mjs';
import { buildFrontend } from './build-frontend.mjs';

await buildIcons();
await buildFrontend();
await build({
  entryPoints: ['src/index.ts'],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  charset: 'utf8',
  minify: true,
  keepNames: true,
  outfile: 'dist/server/worker.mjs',
});
console.log('Built the shared API for Node.js + persistent SQLite.');
