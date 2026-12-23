// @ts-check
// The published OpenAPI document, generated from the operation registry (src/registry.ts) and the root
// OAuth and MCP operations (src/index.ts). The docs build writes it to public/openapi.json.
import { importSource } from './source-bundle.mjs';

/** @type {{ openApi: (operations: object[]) => { paths: object }, operations: object[], rootRoutes: object[] }} */
const source = await importSource(`
  export {openApi} from './src/openapi.ts';
  export {operations} from './src/registry.ts';
  export {rootRoutes} from './src/index.ts';
`);

export const spec = source.openApi([
  ...source.operations,
  ...source.rootRoutes.filter((route) => 'match' in route),
]);
