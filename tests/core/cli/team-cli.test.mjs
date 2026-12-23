import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { deliveryFixture } from '../../helpers/native-server.mjs';
import { cliEnv, clients, currentClient as current, runCli } from '../../helpers/cli.mjs';

for (const client of clients)
  test(`${client.name}: saved keys, DMs, replies and Team remain interoperable`, async (t) => {
    const { root: directory, app, url, call: api, owner } = await deliveryFixture(t);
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
      const { code, stdout, stderr } = await runCli(args, source, {
        ...cliEnv(directory),
        AGENTPEERCHAT_CONFIG: profiles[index],
        AGENTPEERCHAT_IDEMPOTENCY_KEY: key || '',
      });
      assert.equal(code, 0, stderr);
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
