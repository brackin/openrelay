import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fixtureApi } from './http.mjs';
import { worker } from './worker.mjs';
import { migrate, openDatabase } from '../../server/sqlite.mjs';
import { cliEnv, cliProfiles, runCli } from './cli.mjs';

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
  const api = fixtureApi(origin, (request) => worker.fetch(request, env));
  const owner = await api('/setup', null, { name: 'Owner', setup_secret: env.SETUP_SECRET });
  const agents = [];
  for (const name of names) agents.push(await api('/agents', owner.access_key, { name }));

  const profiles = await cliProfiles(directory, origin, agents, {
    fields: { fixture: 'Preserve the selected profile' },
    onboarding: '{"receiving":{"mode":"manual"}}\n',
  });

  const requestLog = join(directory, 'requests.jsonl');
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
    {
      entry = entries[distribution],
      loseResponse = false,
      key,
      input,
      cwd,
      operationId,
      turn,
    } = {},
  ) {
    const childEnv = { ...baseEnv, OPENRELAY_CONFIG: profiles.paths[index] };
    if (operationId) childEnv.OPENRELAY_OPERATION_ID = operationId;
    if (turn) childEnv.OPENRELAY_TURN = turn;
    if (loseResponse) childEnv.OPENRELAY_TEST_LOSE_RESPONSE = '1';
    if (key !== undefined) childEnv.OPENRELAY_IDEMPOTENCY_KEY = key;
    const result = await runCli(args, entry, childEnv, input, cwd);
    for (const agent of agents)
      assert.ok(
        !(result.stdout + result.stderr).includes(agent.token.token),
        'do not expose access keys',
      );
    await profiles.assertUnchanged();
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
