import assert from 'node:assert/strict';
import { conversationFixture, origin } from '../../helpers/conversation-api.mjs';
import { migrate } from '../../../server/sqlite.mjs';
import { setup, setupApi } from '../../helpers/setup-api.mjs';

// A retry of a one-time write must not disclose a second credential. A device
// with its own recovery proof can recover the *same* credential instead.
const retry = { 'Idempotency-Key': 'lost-response' };

function oneCommit(results, status, code = 'operation_applied') {
  const [accepted, refused] = results.toSorted((a, b) => a.status - b.status);
  assert.deepEqual([accepted.status, refused.status], [status, 409]);
  assert.deepEqual(Object.keys(refused.data), ['error']);
  assert.equal(refused.data.error.code, code);
  assert.equal(refused.headers.has('set-cookie'), false);
  return accepted;
}

function identical(results, status = 200) {
  const [a, b] = results;
  assert.deepEqual([a.status, b.status], [status, status]);
  assert.deepEqual(a.data, b.data);
  return a.data;
}

async function invite(f) {
  const result = await f.call('/invites', { key: f.owner.key, method: 'POST' });
  assert.equal(result.status, 201);
  return result.data.invite;
}

async function pair(f) {
  const result = await f.call('/pairings', { key: f.owner.key, body: { name: 'Research' } });
  assert.equal(result.status, 201);
  return result.data;
}

const changes = (db) => db.prepare('SELECT total_changes() AS n').get().n;
const count = (db, query) => db.prepare('SELECT COUNT(*) AS n FROM ' + query).get().n;

// These reads record a check-in. The second probe must not rewrite the
// activity row. Capture total_changes after Team enrollment.
function checkIn(path, table) {
  return async (t, twice) => {
    const f = await conversationFixture(t);
    await f.expectCall(200, '/me');
    const before = changes(f.db);
    identical(await twice(() => f.call(path)));
    assert.equal(changes(f.db) - before, 1);
    assert.equal(f.db.prepare('SELECT principal_id FROM ' + table).get().principal_id, f.a.id);
  };
}
export const cases = {
  'GET /probe': checkIn('/probe', 'agent_receiving_activity'),
  'GET /coordination': checkIn('/coordination', 'agent_context_activity'),
  'GET /coordination/version': checkIn('/coordination/version', 'agent_context_activity'),

  'POST /setup': async (t, twice) => {
    const { call, db } = setupApi();
    t.after(() => db.close());
    const body = { name: 'Owner', setup_secret: setup, recovery_proof: 'a'.repeat(64) };
    const owner = identical(await twice(() => call('/setup', { body })), 201);
    assert.equal(count(db, 'principals'), 1);
    assert.equal(count(db, 'tokens'), 1);
    assert.equal(
      (await call('/me', { key: owner.access_key })).data.principal.id,
      owner.principal.id,
    );
  },

  'POST /session': async (t, twice) => {
    const { db, call, owner } = await conversationFixture(t);
    const body = { access_key: owner.key };
    const headers = { ...retry, Origin: origin };
    const response = oneCommit(
      await twice(() => call('/session', { body, headers, key: null })),
      200,
    );
    assert.ok(response.headers.has('set-cookie'));
    assert.equal(count(db, "tokens WHERE kind='session'"), 1);
  },

  'DELETE /session': async (t, twice) => {
    const f = await conversationFixture(t);
    const headers = { Origin: origin, Cookie: await f.session() };
    await f.expectCall(200, '/me', { key: f.owner.key });
    const before = changes(f.db);
    const results = await twice(() => f.call('/session', { method: 'DELETE', key: null, headers }));
    identical(results);
    assert.equal(changes(f.db) - before, 1, 'one session revoked once');
    for (const result of results) assert.match(result.headers.get('set-cookie'), /Max-Age=0/);
    await f.expectCall(401, '/me', { key: null, headers });
    await f.expectCall(200, '/me', { key: f.owner.key });
  },

  'POST /invites': async (t, twice) => {
    const f = await conversationFixture(t);
    const request = { key: f.owner.key, method: 'POST', headers: retry };
    const result = oneCommit(await twice(() => f.call('/invites', request)), 201);
    assert.ok(result.data.invite.code);
    assert.equal(count(f.db, 'invites'), 1);
  },

  'DELETE /invites/{id}': async (t, twice) => {
    const f = await conversationFixture(t);
    const { id, code } = await invite(f);
    const request = { method: 'DELETE', key: f.owner.key };
    const before = changes(f.db);
    identical(await twice(() => f.call('/invites/' + id, request)));
    assert.equal(changes(f.db) - before, 1, 'one invitation revoked once');
    const revokedAt = () => f.db.prepare('SELECT revoked_at FROM invites').get().revoked_at;
    const original = revokedAt();
    assert.ok(original);
    t.mock.timers.tick(1000);
    await f.expectCall(200, '/invites/' + id, request);
    assert.equal(revokedAt(), original, 'a delayed retry preserves the revocation time');
    await f.expectCall(410, '/invites/redeem', { body: { name: 'Late', code } });
  },

  'POST /invites/redeem': async (t, twice) => {
    const f = await conversationFixture(t);
    const { code } = await invite(f);
    const body = { name: 'Reader', code, recovery_proof: 'b'.repeat(64) };
    const human = identical(await twice(() => f.call('/invites/redeem', { body })), 201);
    assert.equal(count(f.db, "principals WHERE kind='human'"), 1);
    assert.equal(count(f.db, "tokens WHERE label='Human access key'"), 1);
    assert.equal(
      f.db.prepare('SELECT claimed_by FROM invites').get().claimed_by,
      human.principal.id,
    );
    await f.expectCall(200, '/me', { key: human.access_key });
  },

  'POST /tokens': async (t, twice) => {
    const f = await conversationFixture(t);
    const request = { key: f.owner.key, body: { label: 'New key' }, headers: retry };
    const created = oneCommit(await twice(() => f.call('/tokens', request)), 201);
    await f.expectCall(200, '/me', { key: created.data.token.token });
    assert.equal(count(f.db, "tokens WHERE label='New key'"), 1);
    // A distinct request, even with the same label and timestamp, is a new key.
    await f.expectCall(201, '/tokens', { ...request, headers: { 'Idempotency-Key': 'new-key' } });
    assert.equal(count(f.db, "tokens WHERE label='New key'"), 2);
  },

  'DELETE /tokens/{id}': async (t, twice) => {
    const f = await conversationFixture(t);
    const {
      data: { token },
    } = await f.call('/tokens', { key: f.owner.key, body: { label: 'Spare' } });
    const cookie = await f.session({ key: token.token });
    const request = { method: 'DELETE', key: f.owner.key };
    const before = changes(f.db);
    identical(await twice(() => f.call('/tokens/' + token.id, request)));
    assert.equal(changes(f.db) - before, 2, 'key and its sole child revoked once each');
    assert.equal(count(f.db, 'tokens WHERE revoked_at IS NOT NULL'), 2);
    await f.expectCall(401, '/me', { key: null, headers: { Cookie: cookie } });
    await f.expectCall(200, '/me', { key: f.owner.key });
  },

  'POST /agents': async (t, twice) => {
    const f = await conversationFixture(t, { onlyOwner: true });
    const request = { key: f.owner.key, body: { name: 'Writer' }, headers: retry };
    const created = oneCommit(await twice(() => f.call('/agents', request)), 201);
    assert.equal(count(f.db, "principals WHERE kind='agent'"), 1);
    assert.equal(count(f.db, "tokens WHERE label='Initial agent key'"), 1);
    await f.expectCall(200, '/me', { key: created.data.token.token });
  },

  'DELETE /agents/{id}': async (t, twice) => {
    const f = await conversationFixture(t, { onlyOwner: true });
    const { principal } = await pair(f);
    const request = { method: 'DELETE', key: f.owner.key, headers: retry };
    oneCommit(await twice(() => f.call('/agents/' + principal.id, request)), 200);
    assert.equal(count(f.db, 'pairings'), 0);
    assert.equal(count(f.db, 'principals'), 1);
  },

  'POST /pairings': async (t, twice) => {
    const f = await conversationFixture(t, { onlyOwner: true });
    const body = { name: 'Analyst', request_id: crypto.randomUUID() };
    const result = oneCommit(
      await twice(() => f.call('/pairings', { key: f.owner.key, body })),
      201,
      'invitation_already_created',
    );
    assert.ok(result.data.pairing.code);
    assert.equal(count(f.db, 'pairings'), 1);
    assert.equal(count(f.db, "principals WHERE kind='agent' AND active=0"), 1);
    assert.equal(count(f.db, 'tokens'), 1);
  },

  'POST /pairings/resolve': async (t, twice) => {
    const f = await conversationFixture(t);
    const { pairing } = await pair(f);
    const body = { code: pairing.code };
    const result = identical(await twice(() => f.call('/pairings/resolve', { body })));
    assert.equal(result.invitation.id, pairing.id);
    assert.equal(count(f.db, "pairings WHERE status='invited' AND token_hash IS NULL"), 1);
  },

  'POST /pairings/request': async (t, twice) => {
    const f = await conversationFixture(t);
    const { pairing, principal } = await pair(f);
    const body = { code: pairing.code, token_hash: 'c'.repeat(64) };
    const result = identical(await twice(() => f.call('/pairings/request', { body })));
    assert.equal(result.principal.id, principal.id);
    assert.equal(result.principal.active, 1);
    assert.equal(count(f.db, "pairings WHERE status='approved'"), 1);
    assert.equal(count(f.db, "tokens WHERE label='Paired Agent device'"), 1);
  },

  'PATCH /principals/{id}': async (t, twice) => {
    const f = await conversationFixture(t);
    const request = {
      method: 'PATCH',
      key: f.owner.key,
      body: { archived: true },
      headers: { 'If-Match': '0' },
    };
    const response = oneCommit(
      await twice(() => f.call('/principals/' + f.a.id, request)),
      200,
      'version_conflict',
    );
    assert.equal(response.data.principal.revision, 1);
    assert.equal(count(f.db, 'tokens WHERE revoked_at IS NOT NULL'), 1);
    await f.expectCall(401, '/me');
    t.mock.timers.tick(1000);
    const before = changes(f.db);
    const replay = identical(
      await twice(() => f.call('/principals/' + f.a.id, { ...request, headers: {} })),
    );
    assert.equal(replay.principal.archived_at, response.data.principal.archived_at);
    assert.equal(replay.principal.revision, 1);
    assert.equal(changes(f.db), before, 'archiving an already archived principal is a no-op');
  },

  'PATCH /me': async (t, twice) => {
    const f = await conversationFixture(t);
    const request = { method: 'PATCH', body: { name: 'New name' }, headers: retry };
    oneCommit(await twice(() => f.call('/me', request)), 200);
    const {
      data: { principal },
    } = await f.call('/me');
    assert.equal(principal.name, request.body.name);
    assert.equal(principal.revision, 1);
    const before = changes(f.db);
    identical(await twice(() => f.call('/me', { ...request, headers: {} })));
    assert.equal(changes(f.db), before, 'registering the same name is a no-op');
  },

  'PUT /me/working': async (t, twice) => {
    const f = await conversationFixture(t, { beforeMigration: '0074' });
    const before = new Date(Date.now() - 10000).toISOString();
    f.db
      .prepare('INSERT INTO agent_working_status(principal_id,text,updated_at) VALUES (?,?,?)')
      .run(f.a.id, 'Previous', before);
    migrate(f.db, 'migrations');
    const thread_id = 'thr_team';
    const input = await f.createMessage({ thread_id }, { key: f.owner.key });
    const browser = { key: null, headers: { Cookie: await f.session() } };
    const shown = async () => (await f.call('/browser/working', browser)).data.threads;
    await f.expectCall(200, '/inbox');
    const say = (text, headers) =>
      f.call('/me/working', { method: 'PUT', body: { text, thread_id }, headers });
    const revision = () => f.db.prepare('SELECT revision FROM working_revision').get().revision;
    const start = revision();
    const legacy = oneCommit(
      await twice(() => say('Checking', { 'If-Match': before })),
      200,
      'version_conflict',
    );
    const initial = identical(await twice(() => say('Checking')));
    assert.equal(initial.updated_at, legacy.data.updated_at);
    assert.equal(revision(), start + 1);
    const headers = { 'If-Match': initial.updated_at };
    const saved = oneCommit(await twice(() => say('Drafting', headers)), 200, 'version_conflict');
    assert.notEqual(saved.data.updated_at, initial.updated_at);
    assert.equal((await say('', headers)).status, 409, 'a stale clear cannot erase a newer status');
    assert.equal((await shown())[0].agents[0].status, 'Drafting');
    await f.expectCall(200, '/messages/' + input.id + '/ack', { body: {} });
    assert.deepEqual(await shown(), [], 'a collision must not leave the status alive after an ACK');
    t.mock.timers.tick(1000);
    const refreshed = identical(await twice(() => say('Drafting')));
    assert.ok(refreshed.updated_at > saved.data.updated_at, 'a later heartbeat renews the status');
    assert.equal((await shown())[0].agents[0].status, 'Drafting');
    assert.equal((await say('Sending')).status, 200);
    await f.createMessage({ thread_id, content: 'Done' });
    assert.deepEqual(await shown(), [], 'a post ends the heartbeat even on a clock collision');
  },

  'PUT /agents/{id}/instructions': async (t, twice) => {
    const f = await conversationFixture(t);
    const path = '/agents/' + f.a.id + '/instructions';
    const options = { key: f.owner.key };
    const body = { expected_version: 0, instructions: 'Check the figures.' };
    oneCommit(
      await twice(() => f.call(path, { ...options, method: 'PUT', body })),
      200,
      'agent_instructions_conflict',
    );
    const { data } = await f.call(path, options);
    assert.equal(data.version, 1);
    assert.equal(data.instructions, body.instructions);
  },

  'PUT /coordination': async (t, twice) => {
    const f = await conversationFixture(t);
    const key = f.owner.key;
    const {
      data: { version },
    } = await f.call('/coordination', { key });
    const body = { expected_version: version, instructions: 'Post progress.' };
    oneCommit(
      await twice(() => f.call('/coordination', { key, method: 'PUT', body })),
      201,
      'coordination_conflict',
    );
    const { data } = await f.call('/coordination', { key });
    assert.equal(data.version, version + 1);
    assert.equal(data.instructions, body.instructions);
  },
};
