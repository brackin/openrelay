import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { worker } from './helpers/worker.mjs';
import { migrate, openDatabase } from '../server/sqlite.mjs';
import { onboard } from '../scripts/onboarding.mjs';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

test('coordination CLI uses the selected private profile and only reads', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'apc-coordination-cli-'));
  const calls = [];
  const server = createServer(async (req, res) => {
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
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await rm(directory, { recursive: true, force: true });
  });
  const profile = join(directory, 'identity.json');
  const identity = {
    url: 'http://127.0.0.1:' + server.address().port,
    token: 'fixture-only-private-key',
    principal_id: 'agt_peer',
    receiving: { mode: 'manual' },
  };
  await writeFile(profile, JSON.stringify(identity), { mode: 0o600 });
  const execute = (args) =>
    promisify(execFile)(process.execPath, ['cli/openrelay.mjs', ...args], {
      env: {
        ...process.env,
        OPENRELAY_CONFIG: profile,
        OPENRELAY_URL: '',
        OPENRELAY_TOKEN: '',
        NODE_USE_ENV_PROXY: '0',
      },
    });
  const run = async (args) => {
    const { stdout } = await execute(args);
    assert.ok(!stdout.includes(identity.token));
    return JSON.parse(stdout);
  };
  assert.equal((await run(['coordination'])).version, 3);
  assert.equal((await run(['coordination', 'check'])).version, 3);
  assert.deepEqual(
    calls.map((call) => call.method),
    ['GET', 'GET'],
  );
  await assert.rejects(
    execute(['coordination', 'ack', '3']),
    /Use coordination or coordination check/,
  );
  assert.equal(calls.length, 2, 'the retired acknowledgment sends nothing');
  assert.ok(calls.every((call) => call.auth === 'Bearer ' + identity.token));
  assert.deepEqual(JSON.parse(await readFile(profile, 'utf8')), identity);
});

test('a restored private manual profile stays manual without its onboarding sidecar', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'apc-manual-restore-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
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
    skillTarget: join(directory, 'skill'),
    env: { PATH: '' },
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
  const database = openDatabase(':memory:');
  migrate(database, resolve('migrations'));
  t.after(() => database.close());
  const env = {
    DB: database,
    SETUP_SECRET: 'test-secret-with-more-than-24-characters',
    ASSETS: { fetch: () => new Response('Not found', { status: 404 }) },
  };
  const api = async (path, { key, body, method = body ? 'POST' : 'GET' } = {}) => {
    const response = await worker.fetch(
      new Request('https://example.test/api/v1' + path, {
        method,
        headers: {
          ...(key ? { Authorization: 'Bearer ' + key } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      }),
      env,
    );
    return { status: response.status, data: await response.json() };
  };
  const owner = (await api('/setup', { body: { name: 'Owner', setup_secret: env.SETUP_SECRET } }))
    .data;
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
  assert.equal(
    (await api('/pairings/resolve', { body: { code: first.data.pairing.code } })).status,
    410,
  );
  assert.equal(
    (await api('/pairings/resolve', { body: { code: replaced.data.pairing.code } })).status,
    200,
  );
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
  assert.equal(
    (await api('/pairings', { key: token, body: { principal_id: id, replace_pending: true } }))
      .status,
    403,
  );
  assert.equal(
    (
      await api('/principals/' + id, {
        key: owner.access_key,
        method: 'PATCH',
        body: { active: false },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await api('/pairings', {
        key: owner.access_key,
        body: { principal_id: id, replace_pending: true },
      })
    ).status,
    400,
  );
  assert.equal((await api('/me', { key: token })).status, 401);
});
