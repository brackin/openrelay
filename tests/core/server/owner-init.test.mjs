import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { nativeServer } from '../../helpers/native-server.mjs';
import { initializeOwner } from '../../../scripts/owner-init.mjs';

test('agent-assisted deployment creates owner once and saves a private sign-in link without exposing initialization credentials', async (t) => {
  const { root, secret, url } = await nativeServer(t);
  await assert.rejects(
    initializeOwner({
      url,
      name: 'Owner',
      setupSecret: 'wrong-but-long-enough-secret',
      directory: root,
    }),
    /403/,
  );
  // The key is returned once, so an unusable directory must fail before the owner exists.
  await writeFile(join(root, 'file'), '');
  const unusable = join(root, 'file', 'access');
  await assert.rejects(initializeOwner({ url, setupSecret: secret, directory: unusable }), {
    code: 'ENOTDIR',
  });
  const result = await initializeOwner({
    url,
    name: 'Owner',
    setupSecret: secret,
    directory: root,
  });
  assert.equal(result.initialized, true);
  const saved = JSON.parse(await readFile(result.file, 'utf8'));
  assert.equal((await stat(result.file)).mode & 0o777, 0o600);
  assert.ok(!JSON.stringify(saved).includes(secret));
  assert.equal(new URL(saved.sign_in_url).search, '');
  assert.equal(
    new URLSearchParams(new URL(saved.sign_in_url).hash.slice(1)).get('access_key'),
    saved.access_key,
  );
  assert.equal(
    (await initializeOwner({ url, name: 'Another owner', setupSecret: secret, directory: root }))
      .reused,
    true,
  );
  assert.equal(JSON.parse(await readFile(result.file, 'utf8')).access_key, saved.access_key);
  const other = await initializeOwner({
    url,
    name: 'Someone',
    setupSecret: secret,
    directory: join(root, 'different-deploy'),
  });
  assert.equal(other.requires_existing_login, true);
  const session = await fetch(url + '/api/v1/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1' },
    body: JSON.stringify({ access_key: saved.access_key }),
  });
  assert.equal(session.status, 200);
  assert.match(session.headers.get('set-cookie'), /HttpOnly/);
});
