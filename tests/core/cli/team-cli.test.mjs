import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { deliveryFixture } from '../../helpers/native-server.mjs';
import {
  cliEnv,
  cliProfiles,
  clients,
  currentClient as current,
  runCli,
} from '../../helpers/cli.mjs';

for (const client of clients)
  test(`${client.name}: saved keys, DMs, replies and Team remain interoperable`, async (t) => {
    const { root: directory, app, url, call: api, owner } = await deliveryFixture(t);
    const a = await api('/agents', owner.access_key, { name: 'Alpha' }),
      b = await api('/agents', owner.access_key, { name: 'Beta' });
    const profiles = await cliProfiles(directory, url, [a, b], {
      onboarding: '{"receiving":{"mode":"manual"}}\n',
    });
    async function run(index, args, { source = client.path, key } = {}) {
      const { code, stdout, stderr } = await runCli(args, source, {
        ...cliEnv(directory),
        OPENRELAY_CONFIG: profiles.paths[index],
        OPENRELAY_IDEMPOTENCY_KEY: key || '',
      });
      assert.equal(code, 0, stderr);
      assert.ok(!stdout.includes(a.token.token) && !stdout.includes(b.token.token));
      return JSON.parse(stdout);
    }
    const report = await run(0, ['doctor']);
    assert.equal(report.connected, true);
    assert.equal(report.agent.id, a.principal.id);
    assert.equal(report.state, 'connected_manual_or_external');
    await assert.rejects(access(profiles.paths[0] + '.automation'), { code: 'ENOENT' });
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
    const content = '👋 @Beta, please check with @Owner.';
    const shared = await run(0, ['team-send', content, '--mention', '@Beta'], {
      source: current,
      key: 'team-via-new-cli',
    });
    assert.equal(shared.message.content, content);
    assert.deepEqual(shared.message.mentions, [b.principal.id]);
    assert.deepEqual(
      app.database
        .prepare('SELECT recipient_id FROM deliveries WHERE message_seq=?')
        .all(shared.message.seq)
        .map((row) => row.recipient_id),
      [b.principal.id],
    );
    assert.ok((await run(1, ['inbox', '--page'])).items.some((m) => m.id === shared.message.id));
    const branchReply = await run(
      1,
      ['reply', shared.message.id, 'A reply stays in the right topic'],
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
    await assert.rejects(
      run(0, ['coordination', 'ack', String(policy.version)]),
      /Use coordination or coordination check/,
    );
    const currentKey =
      app.database.prepare('SELECT revoked_at FROM tokens WHERE id=?').get(a.token.id) ?? null;
    assert.equal(currentKey.revoked_at, null);
    assert.equal((await run(0, ['me'])).principal.id, a.principal.id);
    await profiles.assertUnchanged();
  });
