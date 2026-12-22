// @ts-check
// The published OpenAPI document, generated from the operation registry (src/registry.ts) and the root
// OAuth and MCP operations (src/index.ts). build-docs writes it to public/openapi.json.
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const bundle = await build({
  stdin: {
    contents:
      "export { openApi } from './src/openapi.ts'; export { operations } from './src/registry.ts'; export { rootRoutes } from './src/index.ts';",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  logLevel: 'error',
});
/** @type {{ openApi: (operations: object[]) => { paths: object }, operations: object[], rootRoutes: object[] }} */
const source = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64')
);

export const spec = source.openApi([
  ...source.operations,
  ...source.rootRoutes.filter((route) => 'match' in route),
]);
