import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { hash as tokenHash } from '../../helpers/worker.mjs';
import { setupApi, setup } from '../../helpers/setup-api.mjs';

// Owner-issued Agent invitations: a single-use link binds and activates exactly one device.
let call, expectCall, db, ownerKey, ownerId, dots;
const proof = () => 'agt_' + crypto.randomUUID().replaceAll('-', '');
const invite = async (body) => {
  const { status, data } = await call('/pairings', { body });
  assert.equal(status, 201);
  return data;
};
const redeem = (code, key) =>
  call('/pairings/request', { key: null, body: { code, token_hash: tokenHash(key) } });

before(async () => {
  ({ call, expectCall, db } = setupApi(() => ownerKey));
  const owner = (
    await call('/setup', { key: null, body: { name: 'Operator', setup_secret: setup } })
  ).data;
  ownerId = owner.principal.id;
  ownerKey = owner.access_key;
  const { principal, token } = (await call('/agents', { body: { name: 'Dots' } })).data;
  dots = { id: principal.id, key: token.token };
});
after(() => db?.close());

test('only the owner can issue an invitation, which contains no device key', async () => {
  await expectCall(401, '/pairings', { key: null, body: {} });
  await expectCall(403, '/pairings', { key: dots.key, body: { name: 'Peer' } });
  const created = await invite({ name: 'Muse phone', avatar: 'preset:muse' });
  assert.equal(created.principal.kind, 'agent');
  assert.equal(created.principal.active, 0);
  assert.equal(created.principal.avatar, 'preset:muse');
  assert.equal(created.name_required, false);
  assert.equal(created.token, undefined, 'no bearer material is issued with an invitation');
  assert.match(created.pairing.url, /^https:\/\/openrelay\.test\/#agent-invite=agp_[0-9a-f]+$/);
  assert.ok(Date.parse(created.pairing.expires_at) > Date.now() + 23 * 3600000);
});

test('resolve exposes only public invitation facts and never binds the invitation', async () => {
  const { pairing, principal } = await invite({ name: 'Resolver' });
  const resolved = await call('/pairings/resolve', {
    key: null,
    body: { code: pairing.code },
  });
  assert.equal(resolved.status, 200);
  assert.deepEqual(Object.keys(resolved.data).sort(), [
    'invitation',
    'name_required',
    'owner_id',
    'principal',
  ]);
  assert.deepEqual(Object.keys(resolved.data.invitation).sort(), ['expires_at', 'id', 'status']);
  assert.deepEqual(Object.keys(resolved.data.principal).sort(), ['id', 'kind', 'name']);
  assert.equal(resolved.data.invitation.status, 'invited');
  assert.equal(resolved.data.principal.id, principal.id);
  assert.equal(resolved.data.owner_id, ownerId);
  assert.ok(!/code_hash|token_hash|token_id|bearer/.test(JSON.stringify(resolved.data)));
  await expectCall(410, '/pairings/resolve', { key: null, body: { code: 'agp_wrong' } });
  assert.equal(
    (await call('/pairings/resolve', { key: null, body: { code: pairing.code } })).status,
    200,
    'resolving is read-only',
  );
});

test('an invitation connects one device immediately and keeps access after it expires', async () => {
  const { pairing } = await invite({ name: 'Instant peer' });
  const devices = [proof(), proof()];
  await expectCall(401, '/me', { key: devices[0] });
  assert.equal((await redeem('wrong', devices[0])).status, 410);
  const raced = await Promise.all(devices.map((key) => redeem(pairing.code, key)));
  assert.deepEqual(raced.map((r) => r.status).sort(), [200, 410]);
  const accepted = raced.find((r) => r.status === 200);
  assert.equal(accepted.data.pairing.status, 'approved');
  assert.equal(accepted.data.pairing.verification_code, undefined);
  assert.equal(accepted.data.owner_id, ownerId);
  const row =
    db
      .prepare('SELECT token_hash, token_id, principal_id FROM pairings WHERE id = ?')
      .get(pairing.id) ?? null;
  await expectCall(410, '/pairings/resolve', { key: null, body: { code: pairing.code } });
  const key = devices[raced.indexOf(accepted)];
  assert.equal(row.token_hash, tokenHash(key));
  assert.equal(row.token_id, accepted.data.token_id);
  const tokens = db.prepare('SELECT hash FROM tokens WHERE principal_id = ?').all(row.principal_id);
  assert.deepEqual(
    tokens.map((token) => token.hash),
    [tokenHash(key)],
  );
  assert.equal((await call('/me', { key })).data.principal.id, row.principal_id);
  const retry = await redeem(pairing.code, key);
  assert.equal(retry.status, 200, 'the bound device may retry');
  assert.equal(retry.data.token_id, row.token_id);
  db.prepare("UPDATE pairings SET expires_at = '2000-01-01T00:00:00Z' WHERE id = ?").run(
    pairing.id,
  );
  await expectCall(200, '/me', { key });
  // Retrying a used proof must not undo a later owner revocation.
  await expectCall(200, `/principals/${row.principal_id}`, {
    method: 'PATCH',
    body: { active: false },
  });
  await redeem(pairing.code, key);
  assert.equal(
    db.prepare('SELECT active FROM principals WHERE id = ?').get(row.principal_id).active,
    0,
  );
  assert.notEqual(
    db.prepare('SELECT revoked_at FROM tokens WHERE id = ?').get(row.token_id).revoked_at,
    null,
  );
});

test('an invited agent receives the saved role and voice on its first context check', async () => {
  const guidance = { instructions: 'Compare options concisely.', voice: 'Direct and calm.' };
  const { principal, pairing } = await invite({ name: 'Scout', ...guidance });
  const saved = await call('/agents/' + principal.id + '/instructions');
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data, { version: 1, ...guidance });

  const key = proof();
  assert.equal((await redeem(pairing.code, key)).status, 200);
  const receiving = async () =>
    (await call('/agents/receiving')).data.items.find((item) => item.id === principal.id);
  const before = await receiving();
  assert.equal(before.last_context_at, null);
  assert.equal(before.oauth_client, null);
  const policy = await call('/coordination', { key });
  assert.equal(policy.status, 200);
  assert.deepEqual(policy.data.agent_instructions, saved.data);
  assert.ok((await receiving()).last_context_at);
});

test('replacing a pending invitation keeps one identity and cannot revive a disabled agent', async () => {
  const { principal, pairing } = await invite({ name: 'Muse' });
  const count = () => db.prepare("SELECT COUNT(*) AS n FROM principals WHERE kind='agent'").get().n;
  const before = count();
  const body = { principal_id: principal.id, replace_pending: true };
  const replaced = await invite(body);
  assert.equal(replaced.principal.id, principal.id);
  assert.equal(replaced.principal.active, 0);
  assert.equal(count(), before);
  await expectCall(410, '/pairings/resolve', { key: null, body: { code: pairing.code } });
  await expectCall(200, '/pairings/resolve', { key: null, body: { code: replaced.pairing.code } });
  const key = proof();
  const joined = await redeem(replaced.pairing.code, key);
  assert.equal(joined.status, 200);
  assert.equal(joined.data.pairing.status, 'approved');
  await expectCall(403, '/pairings', { key, body });
  await expectCall(200, '/principals/' + principal.id, {
    method: 'PATCH',
    body: { active: false },
  });
  await expectCall(400, '/pairings', { body });
  await expectCall(401, '/me', { key });
});

test('an archived unused identity must be restored before replacing or redeeming an invitation', async () => {
  const { principal, pairing } = await invite({ name: 'Archived invitee' });
  const archive = (archived) =>
    expectCall(200, '/principals/' + principal.id, {
      method: 'PATCH',
      body: { archived },
    });
  const body = { principal_id: principal.id, replace_pending: true };
  await archive(true);
  const replacement = await call('/pairings', { body });
  assert.equal(replacement.status, 409);
  assert.equal(replacement.data.error.code, 'agent_archived');
  assert.equal((await redeem(pairing.code, proof())).status, 410);

  // A replacement created by a previous release could already be outstanding.
  db.prepare("UPDATE pairings SET status='invited' WHERE id=?").run(pairing.id);
  await expectCall(410, '/pairings/resolve', { key: null, body: { code: pairing.code } });
  assert.equal((await redeem(pairing.code, proof())).status, 410);
  assert.equal(
    db.prepare('SELECT 1 FROM tokens WHERE principal_id=?').get(principal.id),
    undefined,
  );
  await archive(false);
  const restored = await invite(body);
  const joined = await redeem(restored.pairing.code, proof());
  assert.equal(joined.status, 200);
  assert.equal(joined.data.principal.active, 1);
  assert.equal(joined.data.principal.archived_at, null);
});

test('invitation requests survive lost responses without exposing links or creating duplicates', async () => {
  const request_id = crypto.randomUUID();
  const path = '/pairings/status/' + request_id;
  await expectCall(404, path);
  const body = { name: 'Workshop', request_id };
  const created = await invite(body);
  const principal_id = created.principal.id;
  await expectCall(409, '/pairings', { body });
  assert.deepEqual((await call(path)).data, { principal_id, status: 'invited' });
  await expectCall(403, path, { key: dots.key });
  await expectCall(401, path, { key: null });
  const replacement = crypto.randomUUID();
  await invite({ principal_id, replace_pending: true, request_id: replacement });
  assert.deepEqual((await call(path)).data, { principal_id, status: 'rejected' });
  db.prepare("UPDATE pairings SET expires_at='2000-01-01T00:00:00Z' WHERE request_id=?").run(
    replacement,
  );
  assert.deepEqual((await call('/pairings/status/' + replacement)).data, {
    principal_id,
    status: 'expired',
  });
  await expectCall(400, '/pairings', { body: { request_id: 'bad' } });
});

test('expiry and disabling the target close an unused invitation', async () => {
  const expiring = (await invite({ name: 'Expiring' })).pairing;
  db.prepare('UPDATE pairings SET expires_at = ? WHERE id = ?').run(
    '2000-01-01T00:00:00Z',
    expiring.id,
  );
  await expectCall(410, '/pairings/resolve', { key: null, body: { code: expiring.code } });
  assert.equal((await redeem(expiring.code, proof())).status, 410);
  const reconnect = (await invite({ principal_id: dots.id })).pairing;
  await expectCall(200, `/principals/${dots.id}`, { method: 'PATCH', body: { active: false } });
  assert.equal(
    db.prepare('SELECT status AS s FROM pairings WHERE id = ?').get(reconnect.id).s,
    'rejected',
  );
  assert.equal((await redeem(reconnect.code, proof())).status, 410);
});

test('new agent defaults use whole names and preserve explicit choices across creation paths', async () => {
  for (const [body, expected] of [
    [{ name: ' Dot ' }, 'preset:dots'],
    [{ name: 'Dots' }, 'preset:dots'],
    [{ name: 'gRoK   Bot' }, 'preset:grok'],
    [{ name: 'Grok' }, 'preset:grok'],
    [{ name: 'GrokBot' }, 'preset:grok'],
    [{ name: 'MUSE' }, 'preset:muse'],
    [{ name: 'Dotty' }, null],
    [{ name: 'Muse research' }, null],
    [{ name: 'Atlas' }, null],
    [{ name: 'Dot', avatar: null }, null],
    [{ name: 'Muse', avatar: 'preset:dots' }, 'preset:dots'],
  ]) {
    assert.equal((await invite(body)).principal.avatar, expected, body.name);
    const { data } = await call('/agents', { body });
    assert.equal(data.principal.avatar, expected, body.name);
  }
});

test('archiving an agent revokes access, hides it from presence and can be restored', async () => {
  const created = (await call('/agents', { body: { name: 'Retired bot' } })).data;
  const agentId = created.principal.id,
    agentKey = created.token.token;
  await expectCall(200, '/me', { key: agentKey });
  await expectCall(400, `/principals/${ownerId}`, { method: 'PATCH', body: { archived: true } });
  await expectCall(400, `/principals/${agentId}`, {
    method: 'PATCH',
    body: { archived: true, active: true },
  });
  const archived = await call(`/principals/${agentId}`, {
    method: 'PATCH',
    body: { archived: true },
  });
  assert.equal(archived.status, 200);
  assert.equal(archived.data.principal.active, 0);
  assert.ok(archived.data.principal.archived_at);
  await expectCall(401, '/me', { key: agentKey });
  const presence = (await call('/agents/presence')).data.items;
  assert.equal(
    presence.some((item) => item.id === agentId),
    false,
  );
  const receiving = (await call('/agents/receiving')).data.items.find((i) => i.id === agentId);
  assert.ok(receiving?.archived_at);
  assert.equal(receiving?.connection_state, 'disabled');
  const restored = await call(`/principals/${agentId}`, {
    method: 'PATCH',
    body: { archived: false },
  });
  assert.equal(restored.status, 200);
  assert.equal(restored.data.principal.archived_at, null);
  assert.equal(restored.data.principal.active, 0);
  // Re-enabling an archived agent directly also clears archived_at.
  await expectCall(200, `/principals/${agentId}`, { method: 'PATCH', body: { archived: true } });
  const reenabled = await call(`/principals/${agentId}`, {
    method: 'PATCH',
    body: { active: true },
  });
  assert.equal(reenabled.status, 200);
  assert.equal(reenabled.data.principal.active, 1);
  assert.equal(reenabled.data.principal.archived_at, null);
});

test('invitation creation respects the instance principal cap', async () => {
  const count = db.prepare('SELECT COUNT(*) AS n FROM principals').get().n;
  for (let n = 0; n < 200 - count; n++)
    db.prepare("INSERT INTO principals(id, name, kind) VALUES (?, ?, 'agent')").run(
      `cap_${n}`,
      `Capacity ${n}`,
    );
  const refused = await call('/pairings', { body: { name: 'Over cap' } });
  assert.equal(refused.status, 409);
  assert.equal(refused.data.error.code, 'principal_limit');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM principals').get().n, 200);
});
