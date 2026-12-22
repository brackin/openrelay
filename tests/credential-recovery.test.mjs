import { test } from 'node:test';
import assert from 'node:assert/strict';
import { worker } from './helpers/worker.mjs';
import { migrate, openDatabase } from '../server/sqlite.mjs';

const origin = 'https://recovery.example.test';

async function fixture(t) {
  const db = openDatabase(':memory:');
  migrate(db, 'migrations');
  t.after(() => db.close());
  const env = {
    DB: db,
    SETUP_SECRET: 'local-credential-recovery-fixture-secret',
    ASSETS: { fetch: () => new Response('', { status: 404 }) },
  };
  async function call(path, { key, method = 'GET', body } = {}) {
    const response = await worker.fetch(
      new Request(origin + '/api/v1' + path, {
        method,
        headers: {
          ...(key ? { Authorization: 'Bearer ' + key } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      env,
    );
    return { status: response.status, data: await response.json() };
  }
  const created = await call('/setup', {
    method: 'POST',
    body: { name: 'Owner', setup_secret: env.SETUP_SECRET },
  });
  assert.equal(created.status, 201);
  const owner = created.data;
  const ownerToken =
    db
      .prepare("SELECT id FROM tokens WHERE principal_id=? AND kind='access'")
      .get(owner.principal.id) ?? null;
  return { db, call, owner, ownerToken };
}

test('a failed human credential write rolls back invite redemption so retry can complete', async (t) => {
  const f = await fixture(t);
  const invitation = await f.call('/invites', { method: 'POST', key: f.owner.access_key });
  assert.equal(invitation.status, 201);
  await f.db.exec(`CREATE TRIGGER reject_fixture_human_key BEFORE INSERT ON tokens
    WHEN NEW.label='Human access key' BEGIN SELECT RAISE(ABORT,'fixture credential failure'); END;`);
  const redeem = () =>
    f.call('/invites/redeem', {
      method: 'POST',
      body: { code: invitation.data.invite.code, name: 'Teammate' },
    });
  assert.equal((await redeem()).status, 503);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM principals WHERE kind='human'").get().n, 0);
  assert.equal(
    f.db.prepare('SELECT claimed_by FROM invites WHERE id=?').get(invitation.data.invite.id)
      .claimed_by,
    null,
  );
  await f.db.exec('DROP TRIGGER reject_fixture_human_key;');
  const recovered = await redeem();
  assert.equal(recovered.status, 201);
  assert.equal(
    (await f.call('/me', { key: recovered.data.access_key })).data.principal.id,
    recovered.data.principal.id,
  );
  assert.equal((await redeem()).status, 410);
  assert.equal(
    f.db.prepare("SELECT COUNT(*) AS n FROM tokens WHERE label='Human access key'").get().n,
    1,
  );
});

test('last-key protection ignores expired replacements and preserves revocation timestamps on retry', async (t) => {
  const f = await fixture(t);
  const expired = await f.call('/tokens', {
    method: 'POST',
    key: f.owner.access_key,
    body: { label: 'Expired fixture' },
  });
  assert.equal(expired.status, 201);
  f.db
    .prepare('UPDATE tokens SET expires_at=? WHERE id=?')
    .run('2000-01-01T00:00:00.000Z', expired.data.token.id);
  const revoke = (id, key = f.owner.access_key) =>
    f.call('/tokens/' + id, { method: 'DELETE', key });
  const blocked = await revoke(f.ownerToken.id);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.error.code, 'last_access_key');
  assert.equal((await f.call('/me', { key: f.owner.access_key })).status, 200);
  assert.equal((await revoke(expired.data.token.id)).status, 200);
  f.db
    .prepare('UPDATE tokens SET revoked_at=? WHERE id=?')
    .run('2001-01-01T00:00:00.000Z', expired.data.token.id);
  assert.equal((await revoke(expired.data.token.id)).status, 200);
  assert.equal(
    f.db.prepare('SELECT revoked_at FROM tokens WHERE id=?').get(expired.data.token.id).revoked_at,
    '2001-01-01T00:00:00.000Z',
  );
  const replacement = await f.call('/tokens', {
    method: 'POST',
    key: f.owner.access_key,
    body: { label: 'Saved replacement' },
  });
  assert.equal((await revoke(f.ownerToken.id)).status, 200);
  assert.equal((await f.call('/me', { key: f.owner.access_key })).status, 401);
  assert.equal((await f.call('/me', { key: replacement.data.token.token })).status, 200);
});

test('a credential that depends on the revoked key is not a recovery replacement', async (t) => {
  const f = await fixture(t);
  const child = await f.call('/tokens', {
    method: 'POST',
    key: f.owner.access_key,
    body: { label: 'Dependent fixture' },
  });
  f.db
    .prepare('UPDATE tokens SET parent_id=? WHERE id=?')
    .run(f.ownerToken.id, child.data.token.id);
  const revokeOwner = () =>
    f.call('/tokens/' + f.ownerToken.id, { method: 'DELETE', key: f.owner.access_key });
  assert.equal((await revokeOwner()).status, 409);
  const parent = await f.call('/tokens', {
    method: 'POST',
    key: f.owner.access_key,
    body: { label: 'Parent fixture' },
  });
  f.db
    .prepare('UPDATE tokens SET parent_id=? WHERE id=?')
    .run(parent.data.token.id, child.data.token.id);
  const past = '2000-01-01T00:00:00.000Z';
  for (const [revoked, expires] of [
    [past, null],
    [null, past],
  ]) {
    f.db
      .prepare('UPDATE tokens SET revoked_at=?,expires_at=? WHERE id=?')
      .run(revoked, expires, parent.data.token.id);
    assert.equal((await f.call('/me', { key: child.data.token.token })).status, 401);
    assert.equal((await revokeOwner()).status, 409);
  }
  assert.equal((await f.call('/me', { key: f.owner.access_key })).status, 200);
});
