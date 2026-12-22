// Bundle the current API source once per test process. Each fixture supplies its own DB and env.
import { build } from 'esbuild';

const bundle = await build({
  stdin: {
    contents: "export {default} from './src/index.ts'; export {hash} from './src/security.ts';",
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
});
export const workerSource = bundle.outputFiles[0].text;
export const { default: worker, hash } = await import(
  'data:text/javascript;base64,' + Buffer.from(workerSource).toString('base64')
);
