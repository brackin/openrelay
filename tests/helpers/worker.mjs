// The CLI fixtures also write this bundle to disk for their subprocesses.
import { bundleSource } from '../../scripts/source-bundle.mjs';

const { source: workerSource, module } = await bundleSource(
  "export {default} from './src/index.ts'; export {hash} from './src/security.ts';",
);
export { workerSource };
export const { default: worker, hash } = module;
