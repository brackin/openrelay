import { test } from 'node:test';
import { StatementSync } from 'node:sqlite';
import { testMessage } from '../../../web/settings/agent-handoff.js';
import assert from 'node:assert/strict';
import { conversationFixture, worker, origin } from '../../helpers/conversation-api.mjs';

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
  const wake = (await f.call('/inbox?include_context=1')).data.context;
  for (const name of ['start', 'get_context']) {
    get.mock.resetCalls();
    all.mock.resetCalls();
    const context = await tool(f, name);
    assert.deepEqual(context.channels, expected);
    assert.deepEqual(context.peers, wake.peers);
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
  const response = await worker.fetch(
    new Request(origin + '/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + key,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    }),
    f.env,
  );
  const { result } = await response.json();
  assert.ok(!result.isError);
  return result.structuredContent;
}

test('MCP setup verifies context without reads and the manual test handles one owner DM', async (t) => {
  const f = await conversationFixture(t);
  const send = async (content) =>
    (await f.send({ to: [f.a.id], content }, { key: f.owner.key })).data.message.id;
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
    assert.ok(titles.includes('Team') && titles.includes('Random'));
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
  assert.ok(text.length <= 1700, `MCP instructions should stay concise (got ${text.length})`);
  for (const feature of ['search_messages', 'ask_owner', 'set_working_status', 'add_reaction'])
    assert.ok(text.includes(feature), `MCP instructions should mention ${feature}`);
});
