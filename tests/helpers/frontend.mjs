// Builds browser assets into a private temp directory for tests.
// Never touches the shared public/ build, so concurrent tests cannot break each other.
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildFrontend } from '../../scripts/build/frontend.mjs';

// Rebuild edited browser sources privately; never replace a concurrent test's assets.
export async function buildTestAssets(t, { prepare } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'openrelay-browser-assets-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const publicPath = join(directory, 'public');
  await cp(resolve('public'), publicPath, { recursive: true });
  await cp(resolve('web'), join(directory, 'web'), { recursive: true });
  if (prepare) await prepare(directory);
  await buildFrontend(directory);
  return publicPath;
}
