import assert from 'node:assert/strict';
import { conversationFixture, origin, worker } from '../../helpers/conversation-api.mjs';
import { McpEventsService } from '../../../server/mcp-events.mjs';
import { jsonRequest } from '../../helpers/http.mjs';

async function rpc(f, method, params, headers = {}) {
  const { status, data } = await jsonRequest(worker, f.env, origin + '/mcp', {
    key: f.a.key,
    body: { jsonrpc: '2.0', id: 1, method, params },
    headers: { Accept: 'application/json, text/event-stream', ...headers },
  });
  assert.equal(status, 200);
  return data;
}

async function events(f, twice) {
  let challenges = 0;
  const service = new McpEventsService(f.db, {
    clock: () => Date.now(),
    fetcher: async (_url, init) => {
      challenges++;
      return Response.json({ challenge: JSON.parse(init.body).challenge });
    },
  });
  f.env.MCP_EVENTS = service;
  try {
    const delivery = { mode: 'webhook', url: 'https://events.example.com/relay' };
    for (const action of ['subscribe', 'unsubscribe']) {
      const method = 'events/' + action;
      const params = {
        name: 'inbox.ready',
        delivery:
          action === 'subscribe'
            ? { ...delivery, secret: 'whsec_' + Buffer.alloc(32, 2).toString('base64') }
            : delivery,
      };
      const pair = await twice(() => rpc(f, method, params, { 'Idempotency-Key': method }));
      assert.equal(pair.filter((x) => x.result).length, 1, method);
      assert.equal(pair.find((x) => x.error)?.error.data.reason, 'operation_applied', method);
      assert.equal(
        f.db.prepare('SELECT count(*) n FROM mcp_event_subscriptions').get().n,
        Number(action === 'subscribe'),
      );
    }
    assert.equal(challenges, 1);
  } finally {
    await service.close();
  }
}

async function tools(t, twice) {
  const f = await conversationFixture(t);
  const catalog = await rpc(f, 'tools/list', {});
  const expected = catalog.result.tools
    .filter((tool) => !tool.annotations?.readOnlyHint)
    .map((tool) => tool.name);
  const exercised = new Set();
  // JSON-RPC ids only correlate replies. Keep that id fixed across independent
  // operations, using the tool's own identity for duplicate work.
  async function pair(name, args, loser) {
    exercised.add(name);
    const results = await twice(() => rpc(f, 'tools/call', { name, arguments: args }));
    const responses = results.map(({ result }) => result.structuredContent);
    assert.deepEqual(
      responses.filter((x) => x.error).map((x) => x.error.code),
      loser ? [loser] : [],
      name,
    );
    if (name === 'claim_delivery')
      assert.deepEqual(responses.map((x) => x.items[0].state).sort(), ['busy', 'claimed']);
    return responses.find((x) => !x.error);
  }

  const thread = await pair('create_thread', {
    title: 'Release',
    members: [f.b.id],
    idempotency_key: 'group',
  });
  const thread_id = thread.thread.id;
  const members = await pair('add_participants', { thread_id, members: [f.c.id] });
  assert.equal(members.members.length, 3);
  const sent = await pair('send_message', {
    thread_id,
    content: 'Review',
    idempotency_key: 'send',
  });
  assert.equal(f.db.prepare('SELECT count(*) n FROM messages').get().n, 1);
  const message_id = sent.message.id;
  const topic_root_id = message_id;
  await pair(
    'edit_message',
    { message_id, content: 'Review today', idempotency_key: 'edit' },
    'operation_applied',
  );
  await pair('add_reaction', { message_id, emoji: '👍' });
  await pair('remove_reaction', { message_id, emoji: '👍' });
  assert.equal(f.db.prepare('SELECT count(*) n FROM reaction_events').get().n, 2);
  await pair('follow_topic', { topic_root_id, following: false });
  await pair('mark_topic_read', { topic_root_id, through_seq: sent.message.seq });
  await pair(
    'ask_owner',
    { topic_root_id, question: 'Proceed?', idempotency_key: 'ask' },
    'operation_applied',
  );
  await pair(
    'clear_owner_question',
    { topic_root_id, idempotency_key: 'clear' },
    'operation_applied',
  );
  await pair(
    'set_working_status',
    { text: 'Reviewing', idempotency_key: 'status' },
    'operation_applied',
  );
  const task = await pair('create_task', { title: 'Review', idempotency_key: 'task' });
  const change = await pair('update_task', {
    task_id: task.task.id,
    expected_revision: 1,
    title: 'Review today',
    idempotency_key: 'change',
  });
  assert.equal(change.task.revision, 2);
  assert.equal(f.db.prepare('SELECT count(*) n FROM workspace_task_history').get().n, 2);

  const incoming = await f.createMessage({ to: [f.a.id] }, { key: f.b.key });
  const attempt = crypto.randomUUID();
  await pair('claim_delivery', { attempt, messages: [{ message_id: incoming.id, revision: 0 }] });
  await pair('acknowledge_message', { attempt, message_id: incoming.id });
  assert.equal(
    f.db.prepare('SELECT count(*) n FROM deliveries WHERE acked_at IS NOT NULL').get().n,
    1,
  );
  assert.deepEqual([...exercised].sort(), expected.sort());
  await events(f, twice);
}

async function selfUpdate(t, twice) {
  const f = await conversationFixture(t);
  const set = (allowed, headers) =>
    f.call('/client/self-update', { method: 'PUT', key: f.owner.key, body: { allowed }, headers });
  const [a, b] = await twice(() => set(false));
  assert.deepEqual([a.status, b.status], [200, 200]);
  assert.equal(a.data.self_update.allowed, false);
  assert.deepEqual(a.data, b.data, 'a retry must not consume a second policy revision');
  const headers = { 'Idempotency-Key': 'enable', 'If-Match': a.data.self_update.updated_at };
  const responses = await twice(() => set(true, headers));
  const [ok, retry] = responses.sort((x, y) => x.status - y.status);
  assert.equal(ok.status, 200);
  assert.ok(ok.data.self_update.updated_at > a.data.self_update.updated_at);
  assert.equal(retry.status, 409);
  assert.equal(retry.data.error.code, 'operation_applied');
  assert.equal((await f.call('/client/release')).data.self_update.allowed, true);
}

export const cases = { 'POST /mcp': tools, 'PUT /client/self-update': selfUpdate };
