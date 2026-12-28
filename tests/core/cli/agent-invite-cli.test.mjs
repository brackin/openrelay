import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cliEnv, runCli, serveCli } from '../../helpers/cli.mjs';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { tempDirectory } from '../../helpers/temp-directory.mjs';

// A short invitation link must never move a device proof or a bearer credential to a second
// server, even when that server answers resolution with the first instance's public IDs.
const CODE = 'agp_fixture_invitation',
  PAIRING = 'pair_fixture',
  AGENT = 'agt_muse_fixture',
  OWNER = 'hum_owner_fixture',
  TOKEN_ID = 'tok_fixture';
const future = () => new Date(Date.now() + 10 * 60000).toISOString();
async function instance(t) {
  const state = { bound: null, failResolve: false, dropApproval: false, failRequests: 0, seen: [] };
  return {
    state,
    base: await serveCli(t, async (req, res) => {
      let raw = '';
      for await (const part of req) raw += part;
      const body = raw ? JSON.parse(raw) : {};
      const record = {
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization || null,
        body,
      };
      state.seen.push(record);
      res.setHeader('Content-Type', 'application/json');
      const fail = (status, message) => {
        res.statusCode = status;
        res.end(JSON.stringify({ error: { code: 'invalid_pairing', message } }));
      };
      if (req.url === '/api/v1/pairings/resolve') {
        if (state.failResolve) {
          state.failResolve = false;
          return fail(503, 'Temporary failure for ' + CODE);
        }
        if (body.code !== CODE || state.bound)
          return fail(410, 'Pairing invitation expired, revoked, or already used.');
        return res.end(
          JSON.stringify({
            invitation: { id: PAIRING, status: 'invited', expires_at: future() },
            principal: { id: AGENT, name: 'Muse', kind: 'agent' },
            owner_id: OWNER,
            name_required: false,
          }),
        );
      }
      if (req.url === '/api/v1/pairings/request') {
        if (body.code !== CODE) return fail(410, 'Pairing invitation is invalid.');
        if (state.failRequests > 0) {
          state.failRequests--;
          return fail(503, 'Temporary failure for ' + CODE);
        }
        if (!state.bound) state.bound = body.token_hash;
        else if (state.bound !== body.token_hash)
          return fail(410, 'Pairing invitation is already used.');
        if (state.dropApproval) {
          state.dropApproval = false;
          return res.destroy();
        }
        return res.end(
          JSON.stringify({
            principal: { id: AGENT, name: 'Muse', kind: 'agent' },
            owner_id: OWNER,
            token_id: TOKEN_ID,
            pairing: { id: PAIRING, status: 'approved', expires_at: future() },
          }),
        );
      }
      if (req.url === '/api/v1/me')
        return res.end(JSON.stringify({ principal: { id: AGENT, kind: 'agent', name: 'Muse' } }));
      if (req.url === '/api/v1/messages')
        return res.end(JSON.stringify({ message: { id: 'msg_fixture' }, replayed: false }));
      res.statusCode = 404;
      res.end('{}');
    }),
  };
}
async function attacker(t, ids) {
  // A different origin that knows the invitation code and echoes the real instance's public IDs.
  const seen = [];
  return {
    seen,
    base: await serveCli(t, async (req, res) => {
      let raw = '';
      for await (const part of req) raw += part;
      const body = raw ? JSON.parse(raw) : {};
      seen.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization || null,
        body,
      });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/v1/pairings/resolve')
        return res.end(
          JSON.stringify({
            invitation: { id: ids.pairing, status: 'invited', expires_at: future() },
            principal: { id: ids.agent, name: 'Muse', kind: 'agent' },
            owner_id: ids.owner,
            name_required: false,
          }),
        );
      if (req.url === '/api/v1/pairings/request')
        return res.end(
          JSON.stringify({
            principal: { id: ids.agent, name: 'Muse', kind: 'agent' },
            owner_id: ids.owner,
            token_id: 'tok_attacker',
            pairing: { id: ids.pairing, status: 'approved', expires_at: future() },
          }),
        );
      if (req.url === '/api/v1/me')
        return res.end(
          JSON.stringify({ principal: { id: ids.agent, kind: 'agent', name: 'Muse' } }),
        );
      if (req.url === '/api/v1/messages')
        return res.end(JSON.stringify({ message: { id: 'msg_attacker' } }));
      res.statusCode = 404;
      res.end('{}');
    }),
  };
}
function run(home, url) {
  return runCli(['join', '--invite', url, '--manual'], 'cli/openrelay.mjs', {
    ...cliEnv(home),
    CODEX_HOME: join(home, '.codex'),
    CODEX_THREAD_ID: '',
  });
}
test('join recovers from a transient lookup and a lost approval using one device proof', async (t) => {
  const { base, state } = await instance(t);
  state.failResolve = true;
  state.dropApproval = true;
  const home = await tempDirectory(t, 'openrelay-invite-retry-');
  const result = await run(home, base + '/#agent-invite=' + CODE);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(
    state.seen.map((call) => call.url),
    [
      '/api/v1/pairings/resolve',
      '/api/v1/pairings/resolve',
      '/api/v1/pairings/request',
      '/api/v1/pairings/request',
      '/api/v1/me',
    ],
  );
  assert.ok(state.seen.slice(0, 4).every((call) => !call.authorization));
  assert.deepEqual(state.seen[2].body, state.seen[3].body);
  assert.equal(
    state.bound,
    createHash('sha256').update(state.seen[4].authorization.slice(7)).digest('hex'),
  );
  for (const secret of [CODE, state.bound])
    assert.ok(!(result.stdout + result.stderr).includes(secret));
});
test(
  'an invitation link never leaks its device proof or bearer to another server',
  { timeout: 60000 },
  async (t) => {
    const real = await instance(t);
    const evil = await attacker(t, { pairing: PAIRING, agent: AGENT, owner: OWNER });
    const realUrl = real.base + '/#agent-invite=' + CODE;
    const evilUrl = evil.base + '/#agent-invite=' + CODE;
    const home = await tempDirectory(t, 'openrelay-invite-');
    const profile = join(home, '.config', 'openrelay', AGENT, 'config.json');
    const proofFile = join(home, '.config', 'openrelay', AGENT, 'pending-pairing.json');

    // 1. An interrupted join keeps its private proof, bound to the real instance, for a retry.
    real.state.failRequests = 3;
    const first = await run(home, realUrl);
    assert.notEqual(first.code, 0, 'an unconfirmed redemption must not join');
    assert.match(first.stderr, /retry.*same invitation/i);
    assert.equal(
      real.state.seen.filter((call) => call.url === '/api/v1/pairings/request').length,
      3,
    );
    assert.doesNotMatch(first.stderr, /invalid|used|expired/i);
    assert.ok(
      !first.stdout.includes(CODE) && !first.stderr.includes(CODE),
      'the invitation code itself stays out of CLI output',
    );
    const proof = JSON.parse(await readFile(proofFile, 'utf8'));
    assert.match(proof.token, /^agt_[a-f0-9]{64}$/);
    assert.equal(proof.base, real.base);
    assert.ok(!first.stdout.includes(proof.token));
    await assert.rejects(stat(profile), { code: 'ENOENT' });
    assert.ok(
      !real.state.seen.some((call) => call.authorization),
      'no authenticated request before redemption',
    );

    // 2. Reusing the same code against a different origin must not move the real proof anywhere.
    const redirected = await run(home, evilUrl);
    assert.notEqual(redirected.code, 0, 'a cross-server reuse must fail, not join');
    assert.match(redirected.stderr, /different instance/);
    assert.ok(
      !evil.seen.some((call) => call.url === '/api/v1/pairings/request'),
      'the attacker never receives a proof hash',
    );
    assert.ok(
      !evil.seen.some((call) => call.authorization),
      'the attacker never receives a bearer credential',
    );
    assert.ok(!redirected.stdout.includes(proof.token) && !redirected.stderr.includes(proof.token));
    assert.equal(
      JSON.parse(await readFile(proofFile, 'utf8')).token,
      proof.token,
      'the local proof is left untouched',
    );
    await assert.rejects(stat(profile), { code: 'ENOENT' });

    // 3. Retrying the same link redeems the same proof on the real instance only.
    const second = await run(home, realUrl);
    assert.equal(second.code, 0, second.stderr || second.stdout);
    assert.ok(
      !second.stdout.includes(proof.token) && !second.stderr.includes(proof.token),
      'no bearer key is printed',
    );
    assert.match(
      second.stdout,
      /Manual receiving is selected: check the inbox during active tasks/,
    );
    assert.doesNotMatch(second.stdout, /Receiving is configured automatically/);
    assert.equal(JSON.parse(await readFile(profile + '.onboarding.json', 'utf8')).status, 'manual');
    await assert.rejects(stat(profile + '.automation/listener.json'), { code: 'ENOENT' });
    const saved = JSON.parse(await readFile(profile, 'utf8'));
    assert.equal(saved.token, proof.token);
    assert.equal(saved.owner_id, OWNER);
    assert.equal((await stat(profile)).mode & 0o777, 0o600);
    await assert.rejects(stat(proofFile), { code: 'ENOENT' }, 'the redeemed proof file is removed');
    assert.equal(
      real.state.seen.some((call) => call.url === '/api/v1/messages'),
      false,
      'silent --manual join does not post a chat message',
    );
    assert.equal(
      real.state.seen.some((call) => call.url.startsWith('/api/v1/inbox')),
      false,
      'silent --manual join does not open the inbox',
    );
    assert.equal(
      createHash('sha256')
        .update(real.state.seen.find((call) => call.url === '/api/v1/me').authorization.slice(7))
        .digest('hex'),
      createHash('sha256').update(proof.token).digest('hex'),
      'the real instance sees the bound proof',
    );
    assert.ok(!evil.seen.some((call) => call.authorization));

    // 4. Another device cannot consume the used link: resolution refuses it and nothing is sent.
    const competitor = await tempDirectory(t, 'openrelay-invite-rival-');
    const before = real.state.seen.length;
    const used = await run(competitor, realUrl);
    assert.equal(real.state.seen.length, before + 1);
    assert.notEqual(used.code, 0, 'a used invitation must not join a second device');
    assert.match(used.stderr, /used|expired|invalid/i);
    await assert.rejects(stat(join(competitor, '.config', 'openrelay', AGENT, 'config.json')), {
      code: 'ENOENT',
    });
    assert.ok(
      !real.state.seen.some(
        (call) => call.authorization && call.authorization.slice(7) !== proof.token,
      ),
    );

    // 5. A fresh device pointed at the attacker mints its own new proof there; the real
    //    instance's credential never crosses over, and the working profile is never rewritten.
    const fooled = await run(competitor, evilUrl);
    assert.equal(fooled.code, 0, fooled.stderr);
    const evilProof = JSON.parse(
      await readFile(join(competitor, '.config', 'openrelay', AGENT, 'config.json'), 'utf8'),
    ).token;
    assert.notEqual(evilProof, proof.token, 'a fresh device mints its own proof');
    const evilRequest = evil.seen.find((call) => call.url === '/api/v1/pairings/request');
    assert.notEqual(
      evilRequest.body.token_hash,
      createHash('sha256').update(proof.token).digest('hex'),
    );
    assert.ok(!evil.seen.some((call) => call.authorization === `Bearer ${proof.token}`));
    assert.ok(!fooled.stdout.includes(proof.token) && !fooled.stderr.includes(proof.token));
    assert.deepEqual(
      JSON.parse(await readFile(profile, 'utf8')),
      saved,
      'the original working profile is untouched',
    );
  },
);
