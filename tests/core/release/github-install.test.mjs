import test from 'node:test';
import assert from 'node:assert/strict';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { cliEnv, runExecutable } from '../../helpers/cli.mjs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

test(
  'an offline Git install with an empty npm cache provides the CLI and skill',
  { timeout: 180000 },
  async (t) => {
    const repository = resolve(import.meta.dirname, '../../..');
    const scratch = await tempDirectory(t, 'openrelay-git-install-');
    const env = cliEnv(scratch);
    async function run(file, ...args) {
      const result = await runExecutable(file, args, env, '', repository);
      assert.equal(result.code, 0, result.stderr);
      return result.stdout;
    }
    // Compare with the exact commit npm received, even when the working tree has edits.
    const ref = (await run('git', 'rev-parse', 'HEAD')).trim();
    const source = 'git+' + pathToFileURL(repository).href + '#' + ref;
    await run(
      'npm',
      'install',
      '--global',
      '--prefix',
      scratch,
      source,
      '--cache',
      join(scratch, 'empty-cache'),
      '--loglevel',
      'error',
      '--offline',
      '--no-audit',
      '--no-fund',
    );
    const cli = join(scratch, 'bin', 'openrelay');
    const pkg = JSON.parse(await run('git', 'show', ref + ':package.json'));
    assert.equal((await run(cli, '--version')).trim(), pkg.version);
    assert.equal(
      await run(cli, 'skill'),
      (await run('git', 'show', ref + ':skills/openrelay/SKILL.md')) + '\n',
    );
    const help = await run(cli, '--help');
    assert.match(help, /^OpenRelay —/);
    assert.match(help, /summary/);
  },
);
