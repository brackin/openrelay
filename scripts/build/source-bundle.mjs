// @ts-check
// OpenAPI and tests need selected exports from the current TypeScript sources, before dist exists.
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

/** @param {string} contents A module of re-exports, resolved from the repository root. */
export async function bundleSource(contents) {
  const result = await build({
    stdin: { contents, resolveDir: fileURLToPath(new URL('../..', import.meta.url)), loader: 'ts' },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'error',
  });
  const source = result.outputFiles[0].text;
  const module = await import(
    'data:text/javascript;base64,' + Buffer.from(source).toString('base64')
  );
  return { source, module };
}

/** @param {string} contents */
export async function importSource(contents) {
  return (await bundleSource(contents)).module;
}
