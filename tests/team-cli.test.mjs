import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { worker } from './helpers/worker.mjs';
import { createApplication } from '../server/app.mjs';
// Only a hung CLI may be killed; a loaded host can make a healthy command slow.
const hangGuard = 120000;
const current = resolve('dist/cli/openrelay.mjs');
const clients = [
  { name: 'current bundled client', path: current },
  {
    name: 'previous deployed 0.1.29-conversations.2 client',
    path: resolve('tests/fixtures/cli-0.1.29-conversations.2/client.mjs'),
  },
];
if (process.env.OPENRELAY_LEGACY_CLI)
  clients.push({
    name: 'previously deployed client',
    path: resolve(process.env.OPENRELAY_LEGACY_CLI),
  });
for (const client of clients)
  test(`${client.name}: saved keys, DMs, replies and Team remain interoperable`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'apc-team-cli-'));
    const app = await createApplication({
      worker,
      databasePath: join(directory, 'db.sqlite'),
      setupSecret: 'team-cli-test-secret-with-32-chars',
      publicUrl: 'http://127.0.0.1',
      assetsDirectory: resolve('public'),
      migrationsDirectory: resolve('migrations'),
    });
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    t.after(async () => {
      app.server.closeAllConnections();
      await app.close();
      await rm(directory, { recursive: true, force: true });
    });
    const url = 'http://127.0.0.1:' + app.server.address().port;
    const api = async (path, key, body) => {
      const r = await fetch(url + '/api/v1' + path, {
        method: body ? 'POST' : 'GET',
        headers: {
          ...(key ? { Authorization: 'Bearer ' + key } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      assert.ok(r.ok, path + ' ' + r.status);
      return r.json();
    };
    const owner = await api('/setup', null, {
      name: 'Owner',
      setup_secret: 'team-cli-test-secret-with-32-chars',
    });
    const a = await api('/agents', owner.access_key, { name: 'Alpha' }),
      b = await api('/agents', owner.access_key, { name: 'Beta' });
    const profiles = [];
    for (const [i, agent] of [a, b].entries()) {
      const path = join(directory, `agent-${i}.json`);
      await writeFile(
        path,
        JSON.stringify({
          url,
          token: agent.token.token,
          principal_id: agent.principal.id,
          receiving: { mode: 'manual' },
        }),
        { mode: 0o600 },
      );
      profiles.push(path);
    }
    async function run(index, args, { source = client.path, key } = {}) {
      const { stdout } = await promisify(execFile)(process.execPath, [source, ...args], {
        env: {
          ...process.env,
          AGENTPEERCHAT_CONFIG: profiles[index],
          AGENTPEERCHAT_URL: '',
          AGENTPEERCHAT_TOKEN: '',
          AGENTPEERCHAT_IDEMPOTENCY_KEY: key || '',
          NODE_USE_ENV_PROXY: '0',
        },
        timeout: hangGuard,
        maxBuffer: 1024 * 1024,
      });
      assert.ok(!stdout.includes(a.token.token) && !stdout.includes(b.token.token));
      return JSON.parse(stdout);
    }
    assert.equal((await run(0, ['me'])).principal.id, a.principal.id);
    const direct = await run(0, ['direct', '@Beta', 'Existing client question'], {
      key: 'legacy-dm',
    });
    const replay = await run(0, ['direct', '@Beta', 'Existing client question'], {
      key: 'legacy-dm',
    });
    assert.equal(replay.message.id, direct.message.id);
    assert.equal(replay.replayed, true);
    const beforeRead = await run(1, ['receipts', direct.message.id], { source: current });
    assert.deepEqual(beforeRead.readers, []);
    assert.ok((await run(1, ['inbox', '--page'])).items.some((m) => m.id === direct.message.id));
    const afterRead = await run(0, ['receipts', direct.message.id], { source: current });
    assert.deepEqual(
      afterRead.readers.map((r) => r.principal_id),
      [b.principal.id],
    );
    assert.equal(afterRead.recipients[0].acked_at, null);
    const reply = await run(1, ['reply', direct.message.id, 'Existing client reply'], {
      key: 'legacy-reply',
    });
    assert.equal(reply.message.reply_to, direct.message.id);
    assert.equal(reply.message.topic_root_id, direct.message.id);
    const directTopic = await run(0, ['topic', direct.message.id], { source: current });
    assert.deepEqual(
      directTopic.items.map((message) => message.id),
      [reply.message.id],
    );
    await run(1, ['ack', direct.message.id]);
    await run(0, ['ack', reply.message.id]);
    assert.equal((await run(0, ['thread', direct.message.thread_id])).length, 2);
    assert.equal((await run(0, ['team'], { source: current })).thread.id, 'thr_team');
    const shared = await run(0, ['team-send', 'A Team question', '--mention', '@Beta'], {
      source: current,
      key: 'team-via-new-cli',
    });
    assert.ok((await run(1, ['inbox', '--page'])).items.some((m) => m.id === shared.message.id));
    const branchReply = await run(
      1,
      ['reply', shared.message.id, 'An old-style reply stays in the right topic'],
      { key: 'legacy-team-reply' },
    );
    assert.equal(branchReply.message.topic_root_id, shared.message.id);
    const topic = await run(0, ['topic', shared.message.id], { source: current });
    assert.equal(topic.root.id, shared.message.id);
    assert.equal(topic.items[0].id, branchReply.message.id);
    const followed = await run(0, ['unfollow', shared.message.id], { source: current });
    assert.equal(followed.following, false);
    const read = await run(0, ['topic-read', shared.message.id, String(branchReply.message.seq)], {
      source: current,
    });
    assert.equal(read.read_seq, branchReply.message.seq);
    assert.ok(
      (await run(0, ['inbox', '--page'])).items.some((m) => m.id === branchReply.message.id),
    );
    const policy = await run(0, ['coordination']);
    assert.ok(policy.instructions);
    if (client.path === current)
      await assert.rejects(
        run(0, ['coordination', 'ack', String(policy.version)]),
        /Use coordination or coordination check/,
      );
    else
      assert.deepEqual(
        await run(0, ['coordination', 'ack', String(policy.version)]),
        { version: policy.version, recorded: false, up_to_date: true },
        'the retired acknowledgment stays harmless for installed clients and says the version is current',
      );
    const currentKey =
      app.database.prepare('SELECT revoked_at FROM tokens WHERE id=?').get(a.token.id) ?? null;
    assert.equal(currentKey.revoked_at, null);
    assert.deepEqual((await api('/me', a.token.token)).principal.id, a.principal.id);
  });
