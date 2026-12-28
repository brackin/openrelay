import { test } from 'node:test';
import { StatementSync } from 'node:sqlite';
import { testMessage } from '../../../web/settings/agent-handoff.js';
import assert from 'node:assert/strict';
import { conversationFixture, mcpCall, worker, origin } from '../../helpers/conversation-api.mjs';

test('MCP context reads enroll once per tool and leave channel rosters to the HTTP API', async (t) => {
  const f = await conversationFixture(t);
  // Cached SELECTs are prepared once. Count executions, including cache hits.
  const get = t.mock.method(StatementSync.prototype, 'get');
  const all = t.mock.method(StatementSync.prototype, 'all');
  const statements = () =>
    [...get.mock.calls, ...all.mock.calls].map((call) => call.this.sourceSQL);
  const readsRoster = (sql) => sql.includes('FROM thread_members tm JOIN principals p');
  const channels = await f.call('/channels');
  assert.equal(channels.status, 200);
  const expected = channels.data.items.map(({ id, title, kind, members }) => {
    assert.ok(members.some((member) => member.id === f.a.id));
    return { id, title, kind };
  });
  assert.ok(statements().some(readsRoster));
  await f.identity('inactive');
  f.db.prepare("UPDATE principals SET active = 0 WHERE id = 'inactive'").run();
  await f.identity('another-human', 'human');
  const { context: wake, task_updates } = (await f.call('/inbox?include_context=1')).data;
  const { release, hash: _alias, ...policy } = wake.coordination;
  for (const name of ['start', 'get_context']) {
    get.mock.resetCalls();
    all.mock.resetCalls();
    const context = await tool(f, name);
    assert.deepEqual(context.channels, expected);
    assert.deepEqual(context.peers, wake.peers);
    assert.deepEqual(context.coordination, policy);
    assert.deepEqual(context.release, release);
    assert.deepEqual(
      name === 'start' ? context.inbox.task_updates : context.task_updates,
      task_updates,
    );
    assert.equal(context.peers.length, 2);
    assert.ok(context.release.mcp_version);
    assert.equal(context.release.mcp_version, context.release.latest_cli_version);
    const queries = statements();
    assert.equal(
      queries.filter((sql) => sql.includes("SELECT id FROM principals WHERE kind='owner'")).length,
      1,
    );
    assert.equal(queries.some(readsRoster), false);
    assert.equal(
      queries.some((sql) => /SELECT (?:\*|[^;]*avatar) FROM principals ORDER BY/i.test(sql)),
      false,
      'Do not load every avatar to return a compact peer list',
    );
  }
});

test('a direct wake can skip the peer query and still use get_context for the directory', async (t) => {
  const f = await conversationFixture(t);
  const input = await f.createMessage({ to: [f.a.id], content: 'Status?' }, f.owner);
  const options = { known_version: 1, attention_only: true, managed: true };
  const get = t.mock.method(StatementSync.prototype, 'all');
  const lean = await tool(f, 'start', { ...options, include_peers: false });
  assert.equal('peers' in lean, false);
  assert.equal(lean.inbox.items[0].id, input.id);
  assert.equal(lean.inbox.claims, true);
  const rosterReads = () =>
    get.mock.calls.filter(({ this: statement }) =>
      statement.sourceSQL.includes('SELECT id, name, description FROM principals'),
    ).length;
  assert.equal(rosterReads(), 0);
  const { peers, ...full } = await tool(f, 'start', options);
  assert.equal(rosterReads(), 1);
  assert.deepEqual(lean, full);
  assert.deepEqual((await tool(f, 'get_context')).peers, peers);
  assert.equal((await mcpCall(f, f.a.key, 'start', { include_peers: 'false' })).isError, true);
});

test('managed MCP wakes skip reserved inputs before pagination and keep them available for recovery', async (t) => {
  const f = await conversationFixture(t);
  const send = () => f.createMessage({ to: [f.a.id] }, { key: f.owner.key });
  const first = await send(),
    second = await send(),
    third = await send(),
    fourth = await send();
  const attempt = crypto.randomUUID();
  const messages = [first, third].map(({ id }) => ({ message_id: id, revision: 0 }));
  const claim = await tool(f, 'claim_delivery', { attempt, messages });
  assert.deepEqual(
    claim.items.map((row) => row.state),
    ['claimed', 'claimed'],
  );
  const options = { attention_only: true, managed: true, limit: 1 };
  const { inbox } = await tool(f, 'start', options);
  assert.equal(inbox.claims, true);
  assert.equal(inbox.items[0].id, second.id);
  assert.equal(inbox.has_more, true);
  const next = await tool(f, 'check_inbox', { ...options, after: inbox.next_cursor });
  assert.equal(next.claims, true);
  assert.equal(next.items[0].id, fourth.id);
  assert.equal(next.has_more, false);
  const reads = f.db
    .prepare('SELECT message_seq FROM message_reads WHERE principal_id=? ORDER BY message_seq')
    .all(f.a.id);
  assert.deepEqual(
    reads.map((row) => row.message_seq),
    [second.seq, fourth.seq],
  );
  const recovery = (await tool(f, 'start', { attention_only: true })).inbox;
  assert.equal(recovery.claims, undefined);
  assert.deepEqual(
    recovery.items.map((m) => m.id),
    [first.id, second.id, third.id, fourth.id],
  );
  const resumed = await tool(f, 'claim_delivery', { action: 'resume', attempt, messages });
  assert.deepEqual(resumed, claim);
});

test('a missing policy records neither setup progress nor message retrieval before retry', async (t) => {
  const f = await conversationFixture(t);
  const message = await f.createMessage({ to: [f.a.id] }, { key: f.owner.key });
  const read = f.db.prepare('SELECT 1 FROM message_reads WHERE message_seq=? AND principal_id=?');
  const setup = f.db.prepare('SELECT 1 FROM agent_context_activity WHERE principal_id=?');
  // Simulate missing initialization without modifying the immutable policy history.
  f.db.exec(
    'CREATE TEMP TABLE coordination_revisions AS SELECT * FROM main.coordination_revisions LIMIT 0',
  );
  await f.expectCall(503, '/coordination');
  const failed = await mcpCall(f, f.a.key, 'start');
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent.error.code, 'coordination_unavailable');
  assert.equal(read.get(message.seq, f.a.id), undefined);
  assert.equal(setup.get(f.a.id), undefined);
  f.db.exec('DROP TABLE temp.coordination_revisions');
  const retry = await tool(f, 'start');
  assert.equal(retry.inbox.items[0].id, message.id);
  assert.ok(read.get(message.seq, f.a.id));
  assert.ok(setup.get(f.a.id));
});

test('standalone MCP reads and writes enroll agents added after a context call', async (t) => {
  const f = await conversationFixture(t);
  await tool(f, 'get_context');
  const members = f.db.prepare(
    "SELECT principal_id FROM thread_members WHERE thread_id='thr_team' AND principal_id=?",
  );
  const reader = await f.identity('new_reader');
  assert.equal(members.get(reader.id), undefined);
  await tool(f, 'check_inbox', {}, reader.key);
  assert.ok(members.get(reader.id));
  const writer = await f.identity('new_writer');
  assert.equal(members.get(writer.id), undefined);
  const sent = await tool(
    f,
    'send_message',
    {
      thread_id: 'thr_team',
      content: 'Joined',
      idempotency_key: 'first-message',
    },
    writer.key,
  );
  assert.equal(sent.message.sender_id, writer.id);
  assert.ok(members.get(writer.id));
});

test('MCP delivers current guidance only to its agent, including on a held policy', async (t) => {
  const f = await conversationFixture(t);
  const set = async (expected_version, instructions, voice) => {
    const response = await f.call('/agents/' + f.a.id + '/instructions', {
      method: 'PUT',
      key: f.owner.key,
      body: { expected_version, instructions, voice },
    });
    assert.equal(response.status, 200);
    return response.data;
  };
  const read = async (name, key) => (await tool(f, name, { known_version: 1 }, key)).coordination;
  const first = await set(0, 'Review the numbers.', 'Lead with the tradeoff.');
  assert.equal(first.voice, 'Lead with the tradeoff.');
  for (const name of ['start', 'get_context']) {
    const data = await read(name, f.a.key);
    assert.equal(data.instructions, undefined);
    assert.deepEqual(data.agent_instructions, first);
    assert.equal((await read(name, f.b.key)).agent_instructions, undefined);
  }
  const cleared = await set(1, '', '');
  assert.equal(cleared.voice, undefined);
  assert.deepEqual((await read('start', f.a.key)).agent_instructions, cleared);
});

async function tool(f, name, args = {}, key = f.a.key) {
  const result = await mcpCall(f, key, name, args);
  assert.ok(!result.isError);
  return result.structuredContent;
}

test('MCP setup verifies context without reads and the manual test handles one owner DM', async (t) => {
  const f = await conversationFixture(t);
  const send = async (content) =>
    (await f.createMessage({ to: [f.a.id], content }, { key: f.owner.key })).id;
  const receipt = async (id) =>
    (await f.call('/messages/' + id + '/receipts', { key: f.owner.key })).data.recipients[0];
  const pending = await send('Another message');
  const id = await send(testMessage);
  const setup = await tool(f, 'get_context');
  assert.equal(setup.me.id, f.a.id);
  assert.equal(setup.owner.id, f.owner.id);
  assert.ok(setup.coordination.instructions);
  assert.equal((await receipt(id)).read_at, null);
  const check = () => tool(f, 'catch_up_topic', { topic_root_id: id, after: 0, limit: 1 });
  const topic = await check();
  assert.equal(topic.topic.sender_id, setup.owner.id);
  assert.equal(topic.items[0].content, testMessage);
  assert.equal(topic.my_last_reply_seq, null);
  const reply = () =>
    tool(f, 'send_message', {
      reply_to: id,
      notify: 'reply',
      content: 'Received.',
      idempotency_key: 'test-' + id,
    });
  const sent = await reply();
  assert.equal(sent.message.reply_to, id);
  assert.equal((await reply()).message.id, sent.message.id);
  assert.ok((await check()).my_last_reply_seq);
  assert.equal((await receipt(id)).acked_at, null);
  await tool(f, 'acknowledge_message', { message_ids: [id] });
  assert.ok((await receipt(id)).acked_at);
  assert.equal((await receipt(pending)).read_at, null);
  assert.equal((await receipt(pending)).acked_at, null);
});

test('get_context and start include readable custom channels and peer descriptions, and MCP instructions cover core features concisely', async (t) => {
  const f = await conversationFixture(t);
  const included = await f.call('/channels', {
    key: f.owner.key,
    headers: { 'Idempotency-Key': 'custom-ch-included' },
    body: { title: 'Design', members: [f.a.id] },
  });
  assert.equal(included.status, 201);
  const hidden = await f.call('/channels', {
    key: f.owner.key,
    headers: { 'Idempotency-Key': 'custom-ch-hidden' },
    body: { title: 'Secret', members: [f.b.id] },
  });
  assert.equal(hidden.status, 201);
  f.db
    .prepare('UPDATE principals SET description = ? WHERE id = ?')
    .run('Research and synthesis specialist', f.b.id);

  for (const name of ['get_context', 'start']) {
    const context = await tool(f, name);
    const titles = context.channels.map((c) => c.title);
    assert.deepEqual(titles, ['Team', 'Design']);
    assert.ok(titles.includes('Design'), `${name} should include readable custom channels`);
    assert.equal(titles.includes('Secret'), false, `${name} must not leak unreadable channels`);
    const peerB = context.peers.find((peer) => peer.id === f.b.id);
    assert.equal(peerB.description, 'Research and synthesis specialist');
  }

  const init = await worker.fetch(
    new Request(origin + '/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + f.a.key,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2026-07-28',
        'Mcp-Method': 'server/discover',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'server/discover',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    }),
    f.env,
  );
  assert.equal(init.status, 200);
  const text = (await init.json()).result.instructions;
  assert.match(text, /wake_for/);
  assert.match(text, /latest_message_id/);
  assert.match(text, /include_peers:false/);
  assert.match(text, /acknowledge_input/);
  assert.match(text, /acknowledged_input/);
  assert.ok(text.length <= 1700, `MCP instructions should stay concise (got ${text.length})`);
  for (const feature of ['search_messages', 'ask_owner', 'set_working_status', 'add_reaction'])
    assert.ok(text.includes(feature), `MCP instructions should mention ${feature}`);
});
