import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { expectStatus } from '../../helpers/http.mjs';
import { writeFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { setup, setupApi } from '../../helpers/setup-api.mjs';
import { onboard } from '../../../scripts/commands/onboarding.mjs';
import { cliEnv, cliFixture, runCli } from '../../helpers/cli.mjs';

test('coordination CLI uses the selected private profile and only reads', async (t) => {
  const calls = [];
  const { root: directory, url } = await cliFixture(t, async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    calls.push({
      method: req.method,
      path: req.url,
      auth: req.headers.authorization,
      body: text ? JSON.parse(text) : undefined,
    });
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
  const execute = (args) =>
    runCli(args, 'cli/openrelay.mjs', { ...cliEnv(directory), OPENRELAY_CONFIG: profile });
  const run = async (args) => {
    const { code, stdout, stderr } = await execute(args);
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
  const retired = await execute(['coordination', 'ack', '3']);
  assert.equal(retired.code, 1);
  assert.match(retired.stderr, /Use coordination or coordination check/);
  assert.equal(calls.length, 2, 'the retired acknowledgment sends nothing');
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
  const { db: database, call: api } = setupApi();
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
  await expectStatus(410, api('/pairings/resolve', { body: { code: first.data.pairing.code } }));
  await expectStatus(200, api('/pairings/resolve', { body: { code: replaced.data.pairing.code } }));
  assert.equal(
    database.prepare("SELECT COUNT(*) AS n FROM principals WHERE kind='agent'").get().n,
    1,
  );
  const token = 'agt_' + randomBytes(32).toString('hex');
  const joined = await api('/pairings/request', {
    body: {
      code: replaced.data.pairing.code,
      token_hash: createHash('sha256').update(token).digest('hex'),
    },
  });
  assert.equal(joined.status, 200);
  assert.equal(joined.data.pairing.status, 'approved');
  await expectStatus(
    403,
    api('/pairings', { key: token, body: { principal_id: id, replace_pending: true } }),
  );
  await expectStatus(
    200,
    api('/principals/' + id, {
      key: owner.access_key,
      method: 'PATCH',
      body: { active: false },
    }),
  );
  await expectStatus(
    400,
    api('/pairings', {
      key: owner.access_key,
      body: { principal_id: id, replace_pending: true },
    }),
  );
  await expectStatus(401, api('/me', { key: token }));
});
