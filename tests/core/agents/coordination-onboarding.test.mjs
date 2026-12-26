import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { writeFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { hash } from '../../helpers/worker.mjs';
import { setup, setupApi } from '../../helpers/setup-api.mjs';
import { onboard } from '../../../scripts/commands/onboarding.mjs';
import { cliEnv, cliFixture, runCli } from '../../helpers/cli.mjs';

test('coordination CLI uses the selected private profile and only reads', async (t) => {
  const calls = [];
  const { root: directory, url } = await cliFixture(t, (req, res) => {
    calls.push({ method: req.method, auth: req.headers.authorization });
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        version: 3,
        ...(req.url.endsWith('/coordination')
          ? { instructions: 'Use short targeted questions.' }
          : {}),
      }),
    );
  });
  const profile = join(directory, 'identity.json');
  const identity = {
    url,
    token: 'fixture-only-private-key',
    principal_id: 'agt_peer',
    receiving: { mode: 'manual' },
  };
  await writeFile(profile, JSON.stringify(identity), { mode: 0o600 });
  const run = async (args) => {
    const { code, stdout, stderr } = await runCli(args, 'cli/openrelay.mjs', {
      ...cliEnv(directory),
      OPENRELAY_CONFIG: profile,
    });
    assert.equal(code, 0, stderr);
    assert.ok(!stdout.includes(identity.token));
    return JSON.parse(stdout);
  };
  assert.equal((await run(['coordination'])).version, 3);
  assert.equal((await run(['coordination', 'check'])).version, 3);
  assert.deepEqual(
    calls.map((call) => call.method),
    ['GET', 'GET'],
  );
  assert.ok(calls.every((call) => call.auth === 'Bearer ' + identity.token));
  assert.deepEqual(JSON.parse(await readFile(profile, 'utf8')), identity);
});

test('a restored private manual profile stays manual without its onboarding sidecar', async (t) => {
  const directory = await tempDirectory(t, 'apc-manual-restore-');
  const profile = join(directory, 'identity.json');
  await writeFile(
    profile,
    JSON.stringify({
      url: 'https://example.test',
      principal_id: 'agt_peer',
      token: 'fixture',
      receiving: { mode: 'manual' },
    }),
    { mode: 0o600 },
  );
  const result = await onboard({
    profile,
    cli: resolve('cli/openrelay.mjs'),
    skillSource: resolve('skills/openrelay/SKILL.md'),
    env: { PATH: '', OPENRELAY_SKILL_DIRECTORY: join(directory, 'skill') },
  });
  assert.equal(result.status, 'manual');
  assert.equal(result.receiving.mode, 'manual');
  assert.equal(
    JSON.parse(await readFile(profile + '.onboarding.json', 'utf8')).receiving.mode,
    'manual',
  );
  assert.equal(JSON.parse(await readFile(profile, 'utf8')).receiving.mode, 'manual');
});

test('owner can replace a never-connected invitation without duplicating or reviving an agent', async (t) => {
  const { db: database, call: api, expectCall } = setupApi();
  t.after(() => database.close());
  const owner = (await api('/setup', { body: { name: 'Owner', setup_secret: setup } })).data;
  const first = await api('/pairings', { key: owner.access_key, body: { name: 'Muse' } });
  assert.equal(first.status, 201);
  const id = first.data.principal.id;
  const replaced = await api('/pairings', {
    key: owner.access_key,
    body: { principal_id: id, replace_pending: true },
  });
  assert.equal(replaced.status, 201);
  assert.equal(replaced.data.principal.id, id);
  assert.equal(replaced.data.principal.active, 0);
  await expectCall(410, '/pairings/resolve', { body: { code: first.data.pairing.code } });
  await expectCall(200, '/pairings/resolve', { body: { code: replaced.data.pairing.code } });
  assert.equal(
    database.prepare("SELECT COUNT(*) AS n FROM principals WHERE kind='agent'").get().n,
    1,
  );
  const token = 'agt_' + randomBytes(32).toString('hex');
  const joined = await api('/pairings/request', {
    body: {
      code: replaced.data.pairing.code,
      token_hash: hash(token),
    },
  });
  assert.equal(joined.status, 200);
  assert.equal(joined.data.pairing.status, 'approved');
  await expectCall(403, '/pairings', {
    key: token,
    body: { principal_id: id, replace_pending: true },
  });
  await expectCall(200, '/principals/' + id, {
    key: owner.access_key,
    method: 'PATCH',
    body: { active: false },
  });
  await expectCall(400, '/pairings', {
    key: owner.access_key,
    body: { principal_id: id, replace_pending: true },
  });
  await expectCall(401, '/me', { key: token });
});
