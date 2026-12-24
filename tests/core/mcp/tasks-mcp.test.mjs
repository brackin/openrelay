import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectAgent } from '../../helpers/mcp-client.mjs';
import { conversationFixture, mcpCall } from '../../helpers/conversation-api.mjs';

for (const mode of ['legacy', { pin: '2026-07-28' }])
  test(`Tasks MCP ${typeof mode === 'string' ? mode : 'modern'} exposes consistent ownership, due dates and results`, async (t) => {
    const f = await conversationFixture(t);
    const a = await connectAgent(t, f.env, f.a, mode),
      b = await connectAgent(t, f.env, f.b, mode),
      c = await connectAgent(t, f.env, f.c, mode);
    const tools = (await a.client.listTools()).tools;
    const reads = ['list_tasks', 'read_task', 'get_task_history', 'read_task_revision'];
    const writes = ['create_task', 'update_task'];
    const actions = ['accept', 'release', 'block', 'unblock', 'complete', 'reopen', 'archive'];
    // Every task write after creation is update_task, with or without an action.
    assert.deepEqual(
      tools.find((tool) => tool.name === 'update_task').inputSchema.properties.action.enum,
      actions,
    );
    for (const action of actions)
      assert.equal(
        tools.some((tool) => tool.name === action + '_task'),
        false,
        action,
      );
    for (const name of [...reads, ...writes]) {
      const tool = tools.find((value) => value.name === name);
      assert.ok(tool, name);
      assert.equal(tool.annotations.readOnlyHint, reads.includes(name));
      assert.equal(tool.annotations.idempotentHint, true);
      if (name !== 'get_task_history')
        assert.equal(tool.inputSchema.properties.compact.type, 'boolean', name);
    }
    const context = await a.call('get_context', {});
    assert.ok(context.release.capabilities.includes('tasks'));
    assert.equal(
      tools.find((tool) => tool.name === 'create_task').inputSchema.properties.available_to_agents
        .type,
      'boolean',
    );
    assert.equal(
      tools.find((tool) => tool.name === 'list_tasks').inputSchema.properties.available.type,
      'boolean',
    );
    const create = {
      title: 'Check the trip plan',
      description: 'One shared answer with sources.',
      requested_to: f.b.id,
      due_at: '2026-12-03T17:30:00-08:00',
      due_timezone: 'America/Los_Angeles',
      idempotency_key: 'mcp-task-create',
    };
    const saved = await a.call('create_task', create);
    assert.equal(saved.isError, false, JSON.stringify(saved));
    const task_id = saved.task.id;
    let current = saved.task;
    assert.equal(current.requested_to, f.b.id);
    assert.equal(current.accepted_by, null);
    assert.equal(current.status, 'open');
    assert.equal(Date.parse(current.due_at), Date.parse(create.due_at));
    assert.equal(current.due_timezone, create.due_timezone);
    assert.equal((await a.call('create_task', create)).replayed, true);
    const compactCreated = await a.call('create_task', { ...create, compact: true });
    assert.equal(compactCreated.replayed, true);
    assert.equal(compactCreated.changed, true);
    assert.equal(compactCreated.message.id, saved.message.id);
    assert.equal(compactCreated.task.id, task_id);
    assert.equal(Object.hasOwn(compactCreated.task, 'description'), false);
    assert.equal(Object.hasOwn(compactCreated.task, 'description_excerpt'), false);
    const compactRead = await b.call('read_task', { task_id, compact: true });
    assert.equal(compactRead.task.description_excerpt, create.description);
    assert.equal(Object.hasOwn(compactRead.task, 'created_at'), false);
    assert.equal(
      (await b.call('list_tasks', { compact: true })).items[0].description_excerpt,
      create.description,
    );
    const inbox = await b.call('check_inbox', { reaction_after: '0' });
    const slimInbox = await b.call('check_inbox', { reaction_after: '0', include_updates: false });
    assert.equal(inbox.isError, false, JSON.stringify(inbox));
    assert.equal(slimInbox.isError, false, JSON.stringify(slimInbox));
    const { task_updates, ...inboxWithoutHints } = inbox;
    assert.ok(task_updates.items.length);
    assert.deepEqual(slimInbox, inboxWithoutHints);
    assert.equal(
      tools.find((tool) => tool.name === 'check_inbox').inputSchema.properties.include_updates.type,
      'boolean',
    );
    assert.equal((await c.call('read_task', { task_id })).error.status, 404);
    assert.deepEqual((await c.call('list_tasks', {})).items, []);
    assert.equal(
      (await b.call('list_tasks', { assigned_to: f.b.id, status: 'open' })).items[0].id,
      task_id,
    );
    assert.equal(
      (
        await a.call('update_task', {
          action: 'accept',
          task_id,
          expected_revision: current.revision,
          idempotency_key: 'mcp-task-wrong-owner',
        })
      ).isError,
      true,
    );
    for (const [args, key] of [
      [{ action: 'accept', result: 'Not an accept field.' }, 'mcp-task-mixed'],
      [{ action: 'block' }, 'mcp-task-no-reason'],
      [{ action: 'complete' }, 'mcp-task-no-result'],
    ]) {
      const refused = await b.call('update_task', {
        task_id,
        expected_revision: current.revision,
        idempotency_key: key,
        ...args,
      });
      assert.equal(refused.isError, true, JSON.stringify(args));
      assert.equal(refused.error.status, 400, JSON.stringify(refused));
    }
    assert.equal((await b.call('read_task', { task_id })).task.revision, current.revision);
    current = (
      await b.call('update_task', {
        action: 'accept',
        task_id,
        expected_revision: current.revision,
        idempotency_key: 'mcp-task-accept',
      })
    ).task;
    assert.equal(current.accepted_by, f.b.id);
    assert.equal(current.status, 'accepted');
    const block = await b.call('update_task', {
      action: 'block',
      task_id,
      expected_revision: current.revision,
      idempotency_key: 'mcp-task-block',
      reason: 'Need the arrival time.',
      blocked_on: f.a.id,
    });
    assert.equal(block.isError, false, JSON.stringify(block));
    current = block.task;
    assert.equal(current.status, 'blocked');
    current = (
      await b.call('update_task', {
        action: 'unblock',
        task_id,
        expected_revision: current.revision,
        idempotency_key: 'mcp-task-unblock',
      })
    ).task;
    const finish = {
      task_id,
      expected_revision: current.revision,
      result: 'Reconciled the calendar and saved the confirmed times.',
      idempotency_key: 'mcp-task-complete',
    };
    const completed = await b.call('update_task', { action: 'complete', ...finish });
    assert.equal(completed.isError, false, JSON.stringify(completed));
    current = completed.task;
    assert.equal(current.status, 'done');
    assert.equal(current.result, finish.result);
    assert.ok(current.completed_at);
    const completedRevision = current.revision;
    assert.equal((await b.call('update_task', { action: 'complete', ...finish })).replayed, true);
    const compactCompleted = await b.call('update_task', {
      action: 'complete',
      ...finish,
      compact: true,
    });
    assert.equal(compactCompleted.replayed, true);
    assert.equal(compactCompleted.task.revision, completedRevision);
    assert.equal(Object.hasOwn(compactCompleted.task, 'result'), false);
    assert.equal(
      (await b.call('read_task_revision', { task_id, revision: completedRevision, compact: true }))
        .task.result_excerpt,
      finish.result,
    );
    const conflict = await a.call('update_task', {
      task_id,
      expected_revision: 1,
      title: 'Stale rename',
      idempotency_key: 'mcp-task-stale',
    });
    assert.equal(conflict.error.status, 409);
    assert.equal(conflict.error.current_revision, current.revision);
    assert.equal((await a.call('read_task', { task_id })).task.result, finish.result);
    const history = await a.call('get_task_history', { task_id, limit: 1 });
    assert.equal(history.has_more, true);
    assert.ok(
      (await a.call('get_task_history', { task_id, limit: 1, after: history.next_cursor })).items[0]
        .revision < history.items[0].revision,
    );
    current = (
      await b.call('update_task', {
        action: 'reopen',
        task_id,
        expected_revision: current.revision,
        idempotency_key: 'mcp-task-reopen',
      })
    ).task;
    if (current.accepted_by)
      current = (
        await b.call('update_task', {
          action: 'release',
          task_id,
          expected_revision: current.revision,
          idempotency_key: 'mcp-task-release',
        })
      ).task;
    assert.equal(current.status, 'open');
    assert.equal(current.accepted_by, null);
    current = (
      await a.call('update_task', {
        task_id,
        expected_revision: current.revision,
        due_at: null,
        due_timezone: null,
        idempotency_key: 'mcp-task-clear-due',
      })
    ).task;
    assert.equal(current.due_at, null);
    assert.equal(current.due_timezone, null);
    current = (
      await a.call('update_task', {
        action: 'archive',
        task_id,
        expected_revision: current.revision,
        archived: true,
        idempotency_key: 'mcp-task-archive',
      })
    ).task;
    assert.equal(current.archived, true);
    assert.equal((await a.call('list_tasks', {})).items.length, 0);
    current = (
      await a.call('update_task', {
        action: 'archive',
        task_id,
        expected_revision: current.revision,
        archived: false,
        idempotency_key: 'mcp-task-unarchive',
      })
    ).task;
    assert.equal(current.archived, false);
    const earlier = await a.call('read_task_revision', { task_id, revision: completedRevision });
    assert.equal(earlier.historical, true);
    assert.equal(earlier.task.result, finish.result);
    const published = await a.call('create_task', {
      title: 'Discuss the next step',
      thread_id: 'thr_team',
      post_to_chat: {},
      idempotency_key: 'mcp-task-card',
    });
    assert.equal(published.isError, false, JSON.stringify(published));
    assert.equal(published.task.thread_id, 'thr_team');
    assert.deepEqual(published.message.content, {
      kind: 'task',
      task_id: published.task.id,
      event: 'created',
    });
    assert.equal(published.message.sender_id, f.a.id);
    assert.equal(published.message.reply_to, undefined);
    const inTopic = {
      title: 'Check the next step',
      thread_id: 'thr_team',
      source_message_id: published.message.id,
      post_to_chat: { reply_to: published.message.id },
      idempotency_key: 'mcp-task-topic-card',
    };
    const reply = await a.call('create_task', inTopic);
    assert.equal(reply.isError, false, JSON.stringify(reply));
    assert.equal(reply.message.topic_root_id, published.message.id);
    assert.equal(reply.message.content.task_id, reply.task.id);
    const retry = await a.call('create_task', inTopic);
    assert.equal(retry.replayed, true);
    assert.equal(retry.message.id, reply.message.id);
    assert.equal(
      (await c.call('read_task', { task_id: published.task.id })).task.id,
      published.task.id,
    );
    const offer = {
      title: 'Any agent can check this',
      available_to_agents: true,
      requested_to: null,
      idempotency_key: 'mcp-task-offer',
    };
    const offered = await a.call('create_task', offer);
    assert.equal(offered.isError, false, JSON.stringify(offered));
    assert.equal(offered.task.available_to_agents, true);
    assert.equal((await a.call('create_task', offer)).replayed, true);
    assert.ok(
      (await c.call('list_tasks', { available: true })).items.some(
        (task) => task.id === offered.task.id,
      ),
    );
    assert.ok(
      (await c.call('get_context', { compact: true })).task_updates.items.some(
        (task) => task.id === offered.task.id && task.available_to_agents,
      ),
    );
    const claimed = await b.call('update_task', {
      action: 'accept',
      task_id: offered.task.id,
      expected_revision: 1,
      idempotency_key: 'mcp-task-claim',
    });
    assert.equal(claimed.isError, false, JSON.stringify(claimed));
    assert.equal(claimed.task.accepted_by, f.b.id);
    const lost = await c.call('update_task', {
      action: 'accept',
      task_id: offered.task.id,
      expected_revision: 1,
      idempotency_key: 'mcp-task-lost-claim',
    });
    assert.equal(lost.error.status, 409);
    assert.equal(
      (await c.call('list_tasks', { available: true })).items.some(
        (task) => task.id === offered.task.id,
      ),
      false,
    );
    assert.equal(
      (await c.call('read_task', { task_id: offered.task.id })).task.accepted_by,
      f.b.id,
    );
    const released = await b.call('update_task', {
      action: 'release',
      task_id: offered.task.id,
      expected_revision: claimed.task.revision,
      idempotency_key: 'mcp-task-return',
    });
    assert.equal(released.task.available_to_agents, true);
    const cleared = await a.call('update_task', {
      task_id: offered.task.id,
      expected_revision: released.task.revision,
      available_to_agents: false,
      requested_to: null,
      idempotency_key: 'mcp-task-unassign',
    });
    assert.equal(cleared.task.available_to_agents, false);
    assert.equal((await c.call('read_task', { task_id: offered.task.id })).error.status, 404);
    assert.ok(
      (await c.call('list_tasks', { available: false })).items.some(
        (task) => task.id === published.task.id,
      ),
      'available:false includes ordinary accessible tasks',
    );
    assert.deepEqual(
      f.db
        .prepare(
          `SELECT DISTINCT json_extract(m.content,'$.task_id') AS task, json_extract(m.content,'$.event') AS event
          FROM deliveries d JOIN messages m ON m.seq=d.message_seq WHERE d.acked_at IS NOT NULL`,
        )
        .all()
        .map((row) => ({ ...row })),
      [{ task: offered.task.id, event: 'available' }],
      'task actions settle only offers that ended, never other inbox deliveries',
    );
  });

test('MCP takes the same task keys as HTTP, refuses unusable send keys, and logs unexpected failures', async (t) => {
  const f = await conversationFixture(t);
  const task = { title: 'Unicode key', idempotency_key: '任务-1' };
  const made = await mcpCall(f, f.a.key, 'create_task', task);
  assert.equal(made.isError, undefined, JSON.stringify(made.structuredContent));
  const replay = await f.call('/tasks', { body: task });
  assert.equal(replay.data.task.id, made.structuredContent.task.id);

  const sent = await mcpCall(f, f.a.key, 'send_message', {
    thread_id: 'thr_team',
    content: 'Hi',
    idempotency_key: 'reply – 1',
  });
  assert.equal(sent.structuredContent.error.code, 'invalid_field');
  assert.equal(sent.structuredContent.error.status, 400);

  const logged = t.mock.method(console, 'error', () => {});
  f.db.exec('ALTER TABLE workspace_tasks RENAME TO broken_tasks');
  const failed = await mcpCall(f, f.a.key, 'list_tasks');
  assert.equal(failed.structuredContent.error.code, 'unavailable');
  assert.deepEqual(
    logged.mock.calls.map(({ arguments: [line] }) => JSON.parse(line)),
    [{ code: 'storage_or_internal_error' }],
  );
});
