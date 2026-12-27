// @ts-check
// Exercise both release formats against disposable workspaces only.
import assert from 'node:assert/strict';

/** @typedef {{ access_key: string, principal: { id: string, kind: string } }} Owner */

/**
 * Pass the generated setup secret on first boot and the returned owner after a restart.
 * @param {string} base
 * @param {{ version: string, revision?: string }} expected
 * @param {string | Owner} credential
 */
export async function checkWorkspace(base, expected, credential) {
  /** @param {string} path @param {RequestInit} [options] */
  const request = (path, options) =>
    fetch(base + path, { ...options, signal: AbortSignal.timeout(5000), redirect: 'error' });
  const response = await request('/api/v1/status');
  assert.equal(response.status, 200);
  const status = /** @type {{version: string, revision?: string, initialized: boolean}} */ (
    await response.json()
  );
  assert.equal(status.version, expected.version);
  assert.equal(status.revision, expected.revision);
  assert.equal(status.initialized, typeof credential !== 'string');
  assert.equal((await request('/release-manifest.json')).status, 404);
  assert.equal((await request('/.dev.vars')).status, 404);
  assert.equal((await request('/api/v1/inbox')).status, 401);
  assert.equal((await request('/.well-known/oauth-protected-resource/mcp')).status, 200);

  let owner = credential;
  if (typeof owner === 'string') {
    assert.ok(owner, 'missing private setup secret');
    const setup = await request('/api/v1/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Taller Norte', setup_secret: owner }),
    });
    assert.equal(setup.status, 201, 'owner creation');
    owner = /** @type {Owner} */ (await setup.json());
    assert.ok(owner.access_key && owner.principal?.id, 'owner credentials missing');
  }
  const me = await request('/api/v1/me', {
    headers: { Authorization: 'Bearer ' + owner.access_key },
  });
  assert.equal(me.status, 200, 'owner sign-in');
  const { principal } = /** @type {Pick<Owner, 'principal'>} */ (await me.json());
  assert.equal(principal.kind, 'owner');
  assert.equal(principal.id, owner.principal.id, 'workspace owner changed');
  return owner;
}
