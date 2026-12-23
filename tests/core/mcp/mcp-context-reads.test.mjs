import { test } from 'node:test';
import { testMessage } from '../../../web/settings/agent-handoff.js';
import assert from 'node:assert/strict';
import { conversationFixture, worker, origin } from '../../helpers/conversation-api.mjs';

test('MCP context reads enroll once per tool and leave channel rosters to the HTTP API', async (t) => {
  const f = await conversationFixture(t);
  const channels = await f.call('/channels');
  assert.equal(channels.status, 200);
  const expected = channels.data.items.map(({ id, title, kind, members }) => {
    assert.ok(members.some((member) => member.id === f.a.id));
    return { id, title, kind };
  });
  const prepare = t.mock.method(f.db, 'prepare');
  for (const name of ['start', 'get_context']) {
    prepare.mock.resetCalls();
    const context = await tool(f, name);
    assert.deepEqual(context.channels, expected);
    assert.ok(context.release.mcp_version);
    assert.equal(context.release.mcp_version, context.release.latest_cli_version);
    const statements = prepare.mock.calls.map((call) => call.arguments[0]);
    assert.equal(
      statements.filter((sql) => sql.includes("SELECT id FROM principals WHERE kind='owner'"))
        .length,
      1,
    );
    assert.equal(
      statements.filter((sql) => sql.includes('FROM thread_members tm JOIN principals p')).length,
      0,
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
