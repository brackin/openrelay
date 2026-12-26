import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { readFile, stat, writeFile, readdir, rmdir } from 'node:fs/promises';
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

test('owner setup preflights its destination and keeps a private recovery file on a late failure', async (t) => {
  const { root, secret, url, app } = await nativeServer(t);
  const file = join(root, 'owner-access.json');
  const setup = () => initializeOwner({ url, setupSecret: secret, directory: root });
  mkdirSync(file);
  await assert.rejects(setup(), /regular file/);
  const status = async () => (await (await fetch(url + '/api/v1/status')).json()).initialized;
  assert.equal(await status(), false);
  await rmdir(file);
  app.server.prependListener('request', (req) => {
    if (req.url === '/api/v1/setup') mkdirSync(file);
  });
  await assert.rejects(setup(), /Recover the private access file/);
  assert.equal(await status(), true);
  const temporary = join(
    root,
    (await readdir(root)).find(
      (name) => name.startsWith('owner-access.json.') && name.endsWith('.tmp'),
    ),
  );
  assert.equal((await stat(temporary)).mode & 0o777, 0o600);
  const saved = JSON.parse(await readFile(temporary, 'utf8'));
  const me = await fetch(url + '/api/v1/me', {
    headers: { Authorization: 'Bearer ' + saved.access_key },
  });
  assert.equal((await me.json()).principal.id, saved.principal_id);
});
