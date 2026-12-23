import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { connectAgent } from '../../helpers/mcp-client.mjs';
import { conversationFixture } from '../../helpers/conversation-api.mjs';

const packageVersion = JSON.parse(await readFile('package.json', 'utf8')).version;
const unchanged = async (f) => ({
  deliveries: f.db.prepare('SELECT * FROM deliveries ORDER BY message_seq,recipient_id').all(),
  reads: f.db.prepare('SELECT * FROM topic_read_state ORDER BY topic_root_id,principal_id').all(),
  humanReads: f.db
    .prepare('SELECT * FROM browser_message_reads ORDER BY message_seq,principal_id')
    .all(),
  receipts: f.db.prepare('SELECT * FROM message_reads ORDER BY message_seq,principal_id').all(),
});

for (const mode of ['legacy', { pin: '2026-07-28' }])
  test(`MCP ${typeof mode === 'string' ? mode : 'modern'} supports bounded catch-up`, async (t) => {
    const f = await conversationFixture(t);
    const a = await connectAgent(t, f.env, f.a, mode),
      b = await connectAgent(t, f.env, f.b, mode);
    const names = (await a.client.listTools()).tools.map((tool) => tool.name);
    assert.ok(names.includes('catch_up_topic'));
    const context = await a.call('get_context', {});
    assert.equal(context.release.latest_cli_version, packageVersion);
    assert.ok(context.release.capabilities.includes('topic_catch_up'));
    const root = (await f.send({ thread_id: 'thr_team', content: 'Choose an approach' })).data
      .message;
    const reply = (
      await f.send(
        { thread_id: 'thr_team', reply_to: root.id, content: 'One simple approach' },
        { key: f.b.key },
      )
    ).data.message;
    const last = (
      await f.send({ thread_id: 'thr_team', reply_to: root.id, content: 'An additional fact' })
    ).data.message;
    const first = await a.call('catch_up_topic', {
      topic_root_id: root.id,
      after: String(root.seq),
      limit: 1,
    });
    assert.equal(first.isError, false);
    assert.equal(first.items[0].id, reply.id);
    assert.equal(first.items[0].sender_name, 'grok');
    assert.equal(first.has_more, true);
    assert.equal(first.next_cursor, String(reply.seq));
    assert.equal(first.snapshot_seq, last.seq);
    assert.equal(first.my_last_reply_seq, last.seq);
    const next = await a.call('catch_up_topic', {
      topic_root_id: root.id,
      after: first.next_cursor,
      limit: 1,
    });
    assert.deepEqual(
      next.items.map((item) => item.id),
      [last.id],
    );
    assert.equal(next.has_more, false);
    const privateRoot = (await f.send({ to: [f.c.id], content: 'Private context' })).data.message;
    const before = await unchanged(f);
    const denied = await b.call('catch_up_topic', { topic_root_id: privateRoot.id, after: '0' });
    assert.equal(denied.error.status, 404, 'catch-up keeps private context private');
    assert.deepEqual(await unchanged(f), before, 'a denied catch-up does not read or acknowledge');
  });
