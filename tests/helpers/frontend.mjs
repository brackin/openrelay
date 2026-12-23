// Builds browser assets into a private temp directory for tests.
// Never touches the shared public/ build, so concurrent tests cannot break each other.
import { cp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tempDirectory } from './temp-directory.mjs';
import { buildFrontend } from '../../scripts/build/frontend.mjs';

// Rebuild edited browser sources privately; never replace a concurrent test's assets.
export async function buildTestAssets(t, { prepare } = {}) {
  const directory = await tempDirectory(t, 'openrelay-browser-assets-');
  const publicPath = join(directory, 'public');
  await cp(resolve('public'), publicPath, { recursive: true });
  await cp(resolve('web'), join(directory, 'web'), { recursive: true });
  if (prepare) await prepare(directory);
  await buildFrontend(directory);
  return publicPath;
}
