import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { worker, workerSource } from './worker.mjs';
import { migrate, openDatabase } from '../../server/sqlite.mjs';
import { cliEnv, runCli } from './cli.mjs';

const execute = promisify(execFile),
  origin = 'https://cli-actions.example.test';

export const distributions = ['source', 'standalone', 'package'];

// Real CLI processes share a disposable worker and SQLite database without opening a port.
export async function cliApi(
  t,
  { names = ['Alpha', 'Beta', 'Gamma'], distribution = 'source' } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'openrelay-cli-actions-'));
  const databasePath = join(directory, 'messages.sqlite'),
    db = openDatabase(databasePath);
  t.after(async () => {
    try {
      db.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  migrate(db, 'migrations');
  const env = { DB: db, SETUP_SECRET: 'cli-actions-fixture-secret-only-32' };
  async function api(path, key, body) {
    const response = await worker.fetch(
      new Request(origin + '/api/v1' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          ...(key ? { Authorization: 'Bearer ' + key } : {}),
          ...(body === undefined
            ? {}
            : { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      env,
    );
    const result = await response.json();
    assert.ok(response.ok, path + ': ' + JSON.stringify(result));
    return result;
  }
  const owner = await api('/setup', null, { name: 'Owner', setup_secret: env.SETUP_SECRET });
  const agents = [];
  for (const name of names) agents.push(await api('/agents', owner.access_key, { name }));

  const profiles = [];
  const onboarding = '{"receiving":{"mode":"manual"}}\n';
  for (const [index, agent] of agents.entries()) {
    const path = join(directory, 'profile-' + index + '.json');
    const text =
      JSON.stringify({
        url: origin,
        token: agent.token.token,
        principal_id: agent.principal.id,
        receiving: { mode: 'manual' },
        fixture: 'Preserve the selected profile',
      }) + '\n';
    await writeFile(path, text, { mode: 0o600 });
    await writeFile(path + '.onboarding.json', onboarding, { mode: 0o600 });
    profiles.push({ path, text });
  }

  const requestLog = join(directory, 'requests.jsonl');
  await writeFile(join(directory, 'worker.mjs'), workerSource);
  await writeFile(requestLog, '');
  const entries = {
    source: 'cli/openrelay.mjs',
    standalone: 'public/openrelay.mjs',
    package: join(directory, 'package/openrelay.mjs'),
  };
  if (distribution === 'package')
    await execute('tar', ['-xzf', resolve('public/openrelay-cli.tgz'), '-C', directory]);

  const baseEnv = {
    ...cliEnv(directory),
    NODE_OPTIONS: '--import=' + new URL('./cli-fetch.mjs', import.meta.url).href,
    OPENRELAY_TEST_ORIGIN: origin,
    OPENRELAY_TEST_ROOT: directory,
  };
  async function run(
    index,
    args,
    { entry = entries[distribution], loseResponse = false, key, input, cwd } = {},
  ) {
    const childEnv = { ...baseEnv, OPENRELAY_CONFIG: profiles[index].path };
    if (loseResponse) childEnv.OPENRELAY_TEST_LOSE_RESPONSE = '1';
    if (key !== undefined) childEnv.OPENRELAY_IDEMPOTENCY_KEY = key;
    const result = await runCli(args, entry, childEnv, input, cwd);
    for (const agent of agents)
      assert.ok(
        !(result.stdout + result.stderr).includes(agent.token.token),
        'do not expose access keys',
      );
    for (const { path, text } of profiles) {
      assert.equal(await readFile(path, 'utf8'), text);
      assert.equal(await readFile(path + '.onboarding.json', 'utf8'), onboarding);
    }
    return result;
  }
  async function success(index, args, options) {
    const result = await run(index, args, options);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const requests = async () =>
    (await readFile(requestLog, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const send = async (index, body) =>
    (
      await api('/messages', agents[index].token.token, {
        type: 'text',
        content: 'Context',
        ...body,
      })
    ).message;
  return { directory, db, owner, agents, api, run, success, send, requests };
}
