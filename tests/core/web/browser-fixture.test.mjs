import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

test(
  'browser fixture closes its server when browser setup fails',
  { timeout: 15000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'openrelay-fixture-cleanup-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const child = join(directory, 'failed-browser.test.mjs');
    const fixture = new URL('../../helpers/native-browser.mjs', import.meta.url).href;
    await writeFile(
      child,
      `
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture } from ${JSON.stringify(fixture)};
test('fixture setup rejects the invalid browser channel', async t => {
  await assert.rejects(nativeBrowserFixture(t, { initialize: false }), /Unsupported chromium channel "openrelay-fixture-invalid-channel"/);
});
`,
    );
    // A leaked fixture listener keeps the child alive after its passing assertion.
    // Require a natural exit; the deadline only terminates a failed regression.
    const env = {
      ...process.env,
      TMPDIR: directory,
      OPENRELAY_BROWSER_CHANNEL: 'openrelay-fixture-invalid-channel',
    };
    delete env.NODE_TEST_CONTEXT;
    // Run the test module directly so a failed deadline cannot orphan a test worker.
    const { stdout } = await promisify(execFile)(process.execPath, ['--test-reporter=tap', child], {
      cwd: resolve(import.meta.dirname, '../../..'),
      timeout: 10000,
      killSignal: 'SIGKILL',
      env,
    });
    assert.match(stdout, /# pass 1\b/);
  },
);
