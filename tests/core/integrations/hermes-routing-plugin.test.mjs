import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('optional Hermes routing hooks keep read receipts and preserve policy boundaries', () => {
  const result = spawnSync(
    'python3',
    ['-B', fileURLToPath(new URL('./hermes_routing_plugin_test.py', import.meta.url))],
    { encoding: 'utf8', timeout: 30000 },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
