import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expectStatus } from '../../helpers/http.mjs';
import { setup, setupApi } from '../../helpers/setup-api.mjs';
import { conversationFixture, origin } from '../../helpers/conversation-api.mjs';

async function fixture(t) {
  const { db, call, expectCall } = setupApi();
  t.after(() => db.close());
  const created = await call('/setup', {
    body: { name: 'Owner', setup_secret: setup },
  });
  assert.equal(created.status, 201);
  const owner = created.data;
  const ownerToken =
    db
      .prepare("SELECT id FROM tokens WHERE principal_id=? AND kind='access'")
      .get(owner.principal.id) ?? null;
  return { db, call, expectCall, owner, ownerToken };
}

test('a failed human credential write rolls back invite redemption so retry can complete', async (t) => {
  const f = await fixture(t);
  const invitation = await f.call('/invites', { method: 'POST', key: f.owner.access_key });
  assert.equal(invitation.status, 201);
  await f.db.exec(`CREATE TRIGGER reject_fixture_human_key BEFORE INSERT ON tokens
    WHEN NEW.label='Human access key' BEGIN SELECT RAISE(ABORT,'fixture credential failure'); END;`);
  const redeem = () =>
    f.call('/invites/redeem', {
      body: { code: invitation.data.invite.code, name: 'Teammate' },
    });
  await expectStatus(503, redeem());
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
  await expectStatus(410, redeem());
  assert.equal(
    f.db.prepare("SELECT COUNT(*) AS n FROM tokens WHERE label='Human access key'").get().n,
    1,
  );
});

test('last-key protection ignores expired replacements and preserves revocation timestamps on retry', async (t) => {
  const f = await fixture(t);
  const expired = await f.call('/tokens', {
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
  await f.expectCall(200, '/me', { key: f.owner.access_key });
  await expectStatus(200, revoke(expired.data.token.id));
  f.db
    .prepare('UPDATE tokens SET revoked_at=? WHERE id=?')
    .run('2001-01-01T00:00:00.000Z', expired.data.token.id);
  await expectStatus(200, revoke(expired.data.token.id));
  assert.equal(
    f.db.prepare('SELECT revoked_at FROM tokens WHERE id=?').get(expired.data.token.id).revoked_at,
    '2001-01-01T00:00:00.000Z',
  );
  const replacement = await f.call('/tokens', {
    key: f.owner.access_key,
    body: { label: 'Saved replacement' },
  });
  await expectStatus(200, revoke(f.ownerToken.id));
  await f.expectCall(401, '/me', { key: f.owner.access_key });
  await f.expectCall(200, '/me', { key: replacement.data.token.token });
});

test('a credential that depends on the revoked key is not a recovery replacement', async (t) => {
  const f = await fixture(t);
  const child = await f.call('/tokens', {
    key: f.owner.access_key,
    body: { label: 'Dependent fixture' },
  });
  f.db
    .prepare('UPDATE tokens SET parent_id=? WHERE id=?')
    .run(f.ownerToken.id, child.data.token.id);
  const revokeOwner = () =>
    f.call('/tokens/' + f.ownerToken.id, { method: 'DELETE', key: f.owner.access_key });
  await expectStatus(409, revokeOwner());
  const parent = await f.call('/tokens', {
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
    await f.expectCall(401, '/me', { key: child.data.token.token });
    await expectStatus(409, revokeOwner());
  }
  await f.expectCall(200, '/me', { key: f.owner.access_key });
});

test('a badly pasted access key is refused as invalid, not reported as an outage', async (t) => {
  const f = await conversationFixture(t);
  for (const access_key of [
    `“${f.owner.key}”`,
    f.owner.key.slice(0, 9) + '\n' + f.owner.key.slice(9),
  ]) {
    const result = await f.call('/session', {
      key: null,
      body: { access_key },
      headers: { Origin: origin },
    });
    assert.equal(result.status, 401);
    assert.equal(result.data.error.code, 'unauthorized');
  }
});

test('hourly app keys never crowd the keys a person can revoke out of the list', async (t) => {
  const f = await conversationFixture(t);
  const insert = f.db.prepare(
    "INSERT INTO tokens(id,principal_id,hash,label,kind,parent_id,created_at) VALUES (?,?,?,'MCP app access','access',?,'2999-01-01T00:00:00.000Z')",
  );
  for (let n = 0; n < 200; n++)
    insert.run('tok_app_' + n, f.a.id, 'app-hash-' + n, 'tok_' + f.a.id);
  const { data } = await f.call('/tokens', { key: f.owner.key });
  assert.deepEqual(data.items.map(({ id }) => id).sort(), [
    'tok_codex',
    'tok_grok',
    'tok_muse',
    'tok_owner',
  ]);
});

test('lost setup and invite responses are recoverable only with the initiating device proof and a live key', async (t) => {
  const { call, db } = setupApi();
  t.after(() => db.close());
  const setupBody = { name: 'Owner', setup_secret: setup, recovery_proof: 'a'.repeat(64) };
  const owner = await call('/setup', { body: setupBody });
  assert.equal(owner.status, 201);
  assert.deepEqual((await call('/setup', { body: setupBody })).data, owner.data);
  await expectStatus(
    409,
    call('/setup', { body: { ...setupBody, recovery_proof: 'b'.repeat(64) } }),
  );
  const invite = await call('/invites', { method: 'POST', key: owner.data.access_key });
  const body = { name: 'Friend', code: invite.data.invite.code, recovery_proof: 'c'.repeat(64) };
  const redeemed = await call('/invites/redeem', { body });
  assert.equal(redeemed.status, 201);
  assert.deepEqual((await call('/invites/redeem', { body })).data, redeemed.data);
  await expectStatus(
    410,
    call('/invites/redeem', { body: { ...body, recovery_proof: 'd'.repeat(64) } }),
  );
  db.prepare("UPDATE tokens SET revoked_at='revoked' WHERE principal_id=?").run(
    redeemed.data.principal.id,
  );
  await expectStatus(410, call('/invites/redeem', { body }));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM tokens').get().n, 2);
});
