// @ts-check
// OpenAPI and tests need selected exports from the current TypeScript sources, before dist exists.
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

/** @param {string} contents A module of re-exports, resolved from the repository root. */
export async function importSource(contents) {
  const result = await build({
    stdin: { contents, resolveDir: fileURLToPath(new URL('../..', import.meta.url)), loader: 'ts' },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'error',
  });
  return import(
    'data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64')
  );
}
