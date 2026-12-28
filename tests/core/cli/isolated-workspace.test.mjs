import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdir, rename, stat, symlink, writeFile } from 'node:fs/promises';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { workspaceTurn } from '../../../scripts/shared/private-state.mjs';
import { setupOptions } from '../../../scripts/commands/onboarding.mjs';
import { parseAutomationFlags } from '../../../scripts/listener/automation.mjs';
import { validateInstallFlags } from '../../../scripts/listener/install.mjs';
import { installRunner, isolatedWorkspace } from '../../../scripts/listener/recipes.mjs';

test('workspace identities separate instances and agents without relying on credentials or profile paths', async (t) => {
  const home = await tempDirectory(t, 'relay-isolation-');
  const workspace = (url, principal_id) => isolatedWorkspace({ HOME: home }, { url, principal_id });
  const first = await workspace('https://one.example.test', 'agt_one');
  assert.equal(first, await workspace('https://one.example.test/', 'agt_one'));
  const other = await workspace('https://one.example.test', 'agt_two');
  assert.notEqual(first, other);
  assert.notEqual(first, await workspace('https://two.example.test', 'agt_one'));
  await workspaceTurn(first, undefined, async () => {
    await workspaceTurn(other, undefined, async () =>
      assert.equal((await stat(other)).isDirectory(), true),
    );
  });
  const moved = join(home, 'moved');
  await rename(first, moved);
  await symlink(moved, first, 'dir');
  await assert.rejects(workspace('https://one.example.test', 'agt_one'), /real directory/);
  const target = join(home, 'private');
  await mkdir(target);
  await symlink(target, join(target, '.openrelay-workspaces'), 'dir');
  await assert.rejects(
    isolatedWorkspace(
      { HOME: target },
      { url: 'https://one.example.test', principal_id: 'agt_one' },
    ),
    /real directory/,
  );
});

test('isolation is explicit and refuses ambiguous or host-managed workspaces', () => {
  const option = '--isolated-workspace';
  const validate = (...args) => validateInstallFlags(parseAutomationFlags(args));
  assert.equal(setupOptions([option, '--runtime', 'claude'], {}).isolatedWorkspace, true);
  assert.equal(setupOptions(['--runtime', 'claude'], {}).isolatedWorkspace, false);
  assert.throws(() => setupOptions([option, option], {}), /Duplicate/);
  assert.throws(() => setupOptions([option, '--workspace', '.'], {}), /isolated-workspace/);
  assert.throws(
    () => setupOptions([option], { OPENRELAY_RUNNER_FILE: '/example' }),
    /isolated-workspace/,
  );
  assert.throws(() => validate('--runtime', 'codex', option, option), /Duplicate/);
  assert.throws(
    () => validate('--runtime', 'claude', option, '--workspace', '.'),
    /isolated-workspace/,
  );
  assert.throws(() => validate('--runtime', 'openclaw', option), /isolated-workspace/);
  assert.throws(() => validate('--runner-file', 'recipe.json', option), /isolated-workspace/);
  for (const host of ['codex', 'hermes', 'opencode', 'claude']) validate('--runtime', host, option);
});

test('a custom recipe cannot bypass the isolated workspace checks', async (t) => {
  const cwd = await tempDirectory(t, 'relay-recipe-');
  const path = join(cwd, 'runner.json');
  const flags = parseAutomationFlags(['--runner-file', path]);
  const recipe = { argv: [process.execPath], cwd, mode: 'native', result_protocol: 'codex' };
  await writeFile(path, JSON.stringify({ ...recipe, isolated_workspace: true }));
  await assert.rejects(installRunner({}, flags), /--isolated-workspace/);
  await writeFile(path, JSON.stringify({ ...recipe, isolated_workspace: false }));
  assert.equal((await installRunner({}, flags)).cwd, cwd);
});

test(
  'a shared checkout wakes on release even while the fallback clock is stopped',
  { timeout: 5000 },
  async (t) => {
    const root = await tempDirectory(t, 'relay-lock-wake-');
    const timer = globalThis.setTimeout;
    const waiting = Promise.withResolvers();
    t.mock.method(globalThis, 'setTimeout', (fn, ms, ...rest) => {
      if (ms === 200) {
        waiting.resolve();
        return timer(fn, 30000, ...rest);
      }
      return timer(fn, ms, ...rest);
    });
    const stopped = new AbortController();
    t.after(() => stopped.abort());
    const alias = join(root, 'alias');
    await symlink(root, alias, 'dir');
    const active = [];
    let second;
    await workspaceTurn(root, stopped.signal, async () => {
      active.push('first');
      second = workspaceTurn(alias, stopped.signal, async () => active.push('second'));
      await waiting.promise;
      assert.deepEqual(active, ['first']);
    });
    await second;
    assert.deepEqual(active, ['first', 'second']);
  },
);
