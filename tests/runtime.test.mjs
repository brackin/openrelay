import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

test('legacy reply bridge URLs serve a stub that points to listen and exits nonzero', () => {
  for (const name of ['openrelay', 'agentgram', 'agentpenpal']) {
    const run = spawnSync(process.execPath, ['public/' + name + '-runtime.mjs', '--once'], {
      encoding: 'utf8',
    });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /reply bridge was removed\. Use `openrelay listen`/);
    assert.equal(run.stdout, '');
  }
});
