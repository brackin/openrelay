import test from 'node:test';
import assert from 'node:assert/strict';
import { globSync } from 'node:fs';
import { resolve } from 'node:path';
import pkg from '../../../package.json' with { type: 'json' };

const repository = resolve(import.meta.dirname, '../../..');

// npm's pacote preparation runs a nested install for any of these script names. Because a global
// install passes its prefix to that nested install, the clone is linked into the prefix and then
// deleted, leaving a dangling CLI. A Git source install must therefore avoid them entirely.
test('the Git source package ships a runnable CLI without npm preparation scripts', () => {
  for (const name of ['prepare', 'build', 'preinstall', 'install', 'postinstall', 'prepack'])
    assert.equal(
      pkg.scripts[name],
      undefined,
      `remove the ${name} lifecycle script that triggers Git preparation`,
    );
  assert.equal(resolve(repository, pkg.bin.openrelay), resolve(repository, 'cli/openrelay.mjs'));
  assert.ok(pkg.files.includes('cli/openrelay.mjs'));
  for (const file of pkg.files)
    assert.ok(globSync(file, { cwd: repository }).length, `published file ${file} must exist`);
});
