import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, globSync } from 'node:fs';
import { resolve, join } from 'node:path';

const repository = resolve(import.meta.dirname, '../../..');
const pkg = JSON.parse(readFileSync(join(repository, 'package.json'), 'utf8'));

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
  assert.ok(
    pkg.files.includes('cli/openrelay.mjs'),
    'the CLI entry point must be published from source',
  );
  const bin = resolve(repository, pkg.bin.openrelay);
  assert.ok(
    existsSync(bin),
    `the bin entry ${pkg.bin.openrelay} must exist in the committed source`,
  );
  assert.ok(bin.startsWith(repository), 'the bin entry must stay inside the package');
  for (const file of pkg.files)
    assert.ok(globSync(file, { cwd: repository }).length, `published file ${file} must exist`);
});

test('setup and agent instructions only advertise the current CLI', () => {
  for (const path of [
    'README.md',
    'START-HERE.md',
    'public/manage.html',
    'web/agents.js',
    'web/app.js',
    'skills/openrelay/SKILL.md',
    'docs/agent-guide.md',
  ])
    assert.doesNotMatch(
      readFileSync(join(repository, path), 'utf8'),
      /agentpeerchat|\brelay-chat\b/i,
      path,
    );
});
