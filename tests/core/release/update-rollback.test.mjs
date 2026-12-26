import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';
import test from 'node:test';
import { replace, stage } from '../../../scripts/update/files.mjs';
import { tempDirectory } from '../../helpers/temp-directory.mjs';

for (const blocked of [false, true])
  test(`update rolls back each replacement${blocked ? ' and preserves an unrestored backup' : ''}`, async (t) => {
    const dir = await tempDirectory(t, 'openrelay-update-');
    const paths = ['existing', 'added', 'previous', 'last'].map((name) => join(dir, name));
    for (const path of paths) if (path !== paths[1]) await fs.writeFile(path, 'old');
    const files = await stage(new Map(paths.map((path) => [path, { bytes: Buffer.from('new') }])));
    const previous = files[2];
    // The last replacement fails after three renames. One restoration can fail independently.
    await fs.rm(files[3].staged);
    if (blocked) {
      const rename = fs.rename;
      const mock = t.mock.method(fs, 'rename', async (from, to) => {
        if (from === previous.backup) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        return rename(from, to);
      });
      syncBuiltinESMExports();
      t.after(() => {
        mock.mock.restore();
        syncBuiltinESMExports();
      });
    }
    await assert.rejects(replace(files), ({ message }) => {
      assert.match(message, /ENOENT/);
      if (blocked) {
        assert.doesNotMatch(message, /previous files were restored/);
        assert.match(message, /rollback incomplete/i);
        assert.ok(message.includes(basename(previous.backup)));
      } else assert.match(message, /previous files were restored/);
      return true;
    });
    assert.equal(await fs.readFile(paths[0], 'utf8'), 'old');
    assert.equal(await fs.readFile(paths[3], 'utf8'), 'old');
    assert.equal(await fs.readFile(previous.target, 'utf8'), blocked ? 'new' : 'old');
    if (blocked) assert.equal(await fs.readFile(previous.backup, 'utf8'), 'old');
    const expected = ['existing', 'previous', 'last'];
    if (blocked) expected.push(basename(previous.backup));
    assert.deepEqual((await fs.readdir(dir)).sort(), expected.sort());
  });
