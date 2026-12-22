import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cliApi, distributions } from './helpers/cli-api.mjs';

async function fixture(t, distribution) {
  const f = await cliApi(t, { names: ['Writer'], distribution });
  const [agent] = f.agents;
  await f.api('/me', agent.token.token);
  return { ...f, agent, run: f.run.bind(null, 0), success: f.success.bind(null, 0) };
}

test('malformed task options and conflicting ownership choices never reach the API', async (t) => {
  const f = await fixture(t);
  const { run, success } = f;
  const current = (await success(['task-create', 'Check arguments'])).task;
  const id = current.id;
  const before = (await f.requests()).length;
  async function reject(args, input = '') {
    const rejected = await run(args, { input });
    assert.equal(rejected.code, 1, args.join(' '));
    assert.equal(rejected.stdout, '');
    assert.equal((await f.requests()).length, before, args.join(' '));
  }
  for (const args of [
    ['tasks', '--limit', '51'],
    ['tasks', '--status', 'running'],
    ['tasks', '--after', 'not-a-cursor'],
    ['tasks', '--unknown'],
    ['task', '../private'],
    ['task', id, '--unknown'],
    ['task-create', 'Bad deadline', '--due-at', '2026-12-03T17:00'],
    ['task-create', 'Bad zone', '--due-at', '2026-12-03T17:00:00Z', '--due-timezone', 'not-a-zone'],
    ['task-create', 'Duplicate input', '--file', 'missing', '--stdin'],
    ['task-complete', id, '--revision', String(current.revision)],
    ['task-edit', id, '--revision', '0', '--clear-due'],
    [
      'task-edit',
      id,
      '--revision',
      String(current.revision),
      '--clear-due',
      '--due-at',
      '2026-12-03T17:00:00Z',
    ],
  ])
    await reject(args);
  for (const [args, json = ''] of [
    [['task-create', 'Conflict', '--any-agent', '--requested-to', f.agent.principal.id]],
    [['task-create', 'Conflict', '--any-agent', '--unassigned']],
    [['task-create', 'Conflict', '--unassigned', '--requested-to', f.agent.principal.id]],
    [['task-create', 'Conflict', '--any-agent', '--stdin'], '{"available_to_agents":false}'],
    [
      ['task-create', 'Conflict', '--any-agent', '--stdin'],
      JSON.stringify({ requested_to: f.agent.principal.id }),
    ],
    [
      ['task-create', 'Conflict', '--requested-to', f.agent.principal.id, '--stdin'],
      '{"available_to_agents":true}',
    ],
    [['task-create', 'Invalid', '--stdin'], '{"available_to_agents":"true"}'],
    [
      ['task-create', 'Invalid', '--stdin'],
      JSON.stringify({ available_to_agents: true, requested_to: f.agent.principal.id }),
    ],
    [['task-edit', id, '--revision', String(current.revision), '--any-agent', '--unassigned']],
    [['tasks', '--available', 'false']],
    [['tasks', '--available', '--available']],
  ])
    await reject(args, json);
});

for (const distribution of distributions)
  test(`Tasks CLI ${distribution} preserves ownership, deadlines, literal text and mutation retries`, async (t) => {
    const f = await fixture(t, distribution);
    const { run, success } = f;
    const text = 'Reconcile `literal code`, $HOME and $(untrusted)\nKeep the second line 😄\n';
    const create = [
      'task-create',
      'Reconcile the plan',
      '--requested-to',
      f.agent.principal.id,
      '--due-at',
      '2026-12-03T17:30:00-08:00',
      '--due-timezone',
      'America/Los_Angeles',
      '--body-stdin',
      '--idempotency-key',
      'task-cli-create',
    ];
    let current = (await success(create, { input: text })).task;
    const id = current.id;
    assert.equal(current.description, text);
    assert.equal(current.status, 'open');
    assert.equal(current.accepted_by, null);
    assert.equal(Date.parse(current.due_at), Date.parse('2026-12-03T17:30:00-08:00'));
    assert.equal(current.due_timezone, 'America/Los_Angeles');
    assert.equal((await success(create, { input: text })).replayed, true);
    assert.equal((await success(['task', id])).task.id, id);
    const listed = await success([
      'tasks',
      '--status',
      'open',
      '--assigned-to',
      f.agent.principal.id,
      '--limit',
      '1',
    ]);
    assert.equal(listed.items[0].id, id);
    assert.equal(
      (
        await success([
          'tasks',
          '--status',
          'open',
          '--assigned-to',
          f.agent.principal.id,
          '--limit',
          '1',
          '--after',
          listed.next_cursor,
        ])
      ).items.length,
      0,
    );
    current = (await success(['task-accept', id, '--revision', String(current.revision)])).task;
    assert.equal(current.accepted_by, f.agent.principal.id);
    assert.equal(current.status, 'accepted');
    const blocked = await success(
      [
        'task-block',
        id,
        '--revision',
        String(current.revision),
        '--blocked-on',
        f.owner.principal.id,
        '--body-stdin',
      ],
      { input: 'Need the arrival time before booking.' },
    );
    current = blocked.task;
    assert.equal(current.status, 'blocked');
    assert.equal(current.blocked_on, f.owner.principal.id);
    current = (await success(['task-unblock', id, '--revision', String(current.revision)])).task;
    assert.equal(current.status, 'accepted');
    const resultFile = join(f.directory, 'result with spaces.md');
    await writeFile(resultFile, text);
    const revision = current.revision;
    const finish = [
      'task-complete',
      id,
      '--revision',
      String(revision),
      '--body-file',
      resultFile,
      '--idempotency-key',
      'task-cli-finish',
    ];
    const lost = await run(finish, { loseResponse: true });
    assert.equal(lost.code, 1);
    assert.match(lost.stderr, /Task change may already be saved/);
    assert.match(lost.stderr, /original revision/);
    const saved = await success(finish);
    assert.equal(saved.replayed, true);
    current = saved.task;
    assert.equal(current.result, text.trim());
    assert.equal(current.status, 'done');
    assert.ok(current.completed_at);
    const completedRevision = current.revision;
    const stale = await run(['task-edit', id, '--revision', '1', '--stdin'], {
      input: '{"title":"Stale edit"}',
    });
    assert.equal(stale.code, 1);
    assert.equal(stale.stdout, '');
    assert.match(stale.stderr, /task_conflict/);
    assert.equal(
      JSON.parse(stale.stderr.trim().split('\n').at(-1)).error.current_revision,
      current.revision,
    );
    const history = await success(['task-history', id, '--limit', '1']);
    assert.equal(history.has_more, true);
    assert.ok(
      (await success(['task-history', id, '--limit', '1', '--after', history.next_cursor])).items[0]
        .revision < history.items[0].revision,
    );
    current = (await success(['task-reopen', id, '--revision', String(current.revision)])).task;
    if (current.accepted_by)
      current = (await success(['task-release', id, '--revision', String(current.revision)])).task;
    assert.equal(current.status, 'open');
    assert.equal(current.accepted_by, null);
    current = (
      await success(['task-edit', id, '--revision', String(current.revision), '--clear-due'])
    ).task;
    assert.equal(current.due_at, null);
    assert.equal(current.due_timezone, null);
    current = (await success(['task-archive', id, '--revision', String(current.revision)])).task;
    assert.equal(current.archived, true);
    assert.equal((await success(['tasks'])).items.length, 0);
    assert.equal((await success(['tasks', '--archived', '1'])).items[0].id, id);
    current = (await success(['task-unarchive', id, '--revision', String(current.revision)])).task;
    assert.equal(current.archived, false);
    const earlier = await success(['task-revision', id, String(completedRevision)]);
    assert.equal(earlier.historical, true);
    assert.equal(earlier.task.result, text.trim());
    const card = {
      input: JSON.stringify({
        title: 'Review together',
        thread_id: 'thr_team',
        post_to_chat: {},
        idempotency_key: 'task-cli-card',
      }),
    };
    const published = await success(['task-create', '--stdin'], card);
    assert.equal(published.task.thread_id, 'thr_team');
    const retry = await success(['task-create', '--stdin'], card);
    assert.equal(retry.task.id, published.task.id);
    assert.equal(retry.replayed, true);
    if (distribution === 'source')
      assert.equal((await success(['task', id], { entry: 'scripts/agent.mjs' })).task.id, id);
  });

for (const distribution of distributions)
  test(`Tasks CLI ${distribution} offers available work and safely changes its requested owner`, async (t) => {
    const f = await fixture(t, distribution);
    const { success } = f;
    const create = [
      'task-create',
      'Anyone can check the itinerary',
      '--any-agent',
      '--body-stdin',
      '--idempotency-key',
      'available-cli-create',
    ];
    const input = 'Check $HOME, `literal text` and the next line\nwithout shell expansion.';
    let current = (await success(create, { input })).task;
    const id = current.id;
    assert.equal(current.available_to_agents, true);
    assert.equal(current.requested_to, null);
    assert.equal(current.accepted_by, null);
    assert.equal(current.description, input);
    const retried = await success(create, { input });
    assert.equal(retried.replayed, true);
    assert.equal(retried.task.id, id);
    let listed = await success(['tasks', '--available']);
    assert.deepEqual(
      listed.items.map((task) => task.id),
      [id],
    );
    assert.equal((await f.requests()).at(-1).query, '?available=1');
    const claim = [
      'task-accept',
      id,
      '--revision',
      String(current.revision),
      '--idempotency-key',
      'available-cli-claim',
    ];
    current = (await success(claim)).task;
    assert.equal(current.accepted_by, f.agent.principal.id);
    assert.equal((await success(claim)).replayed, true);
    assert.equal((await success(['tasks', '--available'])).items.length, 0);
    current = (await success(['task-release', id, '--revision', String(current.revision)])).task;
    assert.equal((await success(['tasks', '--available'])).items[0].id, id);
    current = (
      await success([
        'task-edit',
        id,
        '--revision',
        String(current.revision),
        '--requested-to',
        f.agent.principal.id,
      ])
    ).task;
    assert.equal(current.available_to_agents, false);
    assert.equal(current.requested_to, f.agent.principal.id);
    assert.equal((await success(['tasks', '--available'])).items.length, 0);
    current = (
      await success(['task-edit', id, '--revision', String(current.revision), '--any-agent'])
    ).task;
    assert.equal(current.available_to_agents, true);
    assert.equal(current.requested_to, null);
    current = (
      await success(['task-edit', id, '--revision', String(current.revision), '--unassigned'])
    ).task;
    assert.equal(current.available_to_agents, false);
    assert.equal(current.requested_to, null);
    const legacy = (await success(['task-create', 'Keep an unassigned draft'])).task;
    assert.equal(legacy.available_to_agents, false);
    assert.equal(legacy.requested_to, null);
    const jsonTask = (
      await success(['task-create', '--stdin'], {
        input: JSON.stringify({
          title: 'Available JSON task',
          available_to_agents: true,
          requested_to: null,
        }),
      })
    ).task;
    assert.equal(jsonTask.available_to_agents, true);
    const file = join(f.directory, 'available task.json');
    await writeFile(
      file,
      JSON.stringify({
        title: 'Available file task',
        available_to_agents: true,
        requested_to: null,
      }),
    );
    assert.equal(
      (await success(['task-create', '--file', file, '--any-agent'])).task.available_to_agents,
      true,
    );
    if (distribution === 'source') {
      listed = await success(['tasks', '--available'], { entry: 'scripts/agent.mjs' });
      assert.ok(listed.items.some((task) => task.id === jsonTask.id));
    }
  });

for (const distribution of distributions)
  test(`Tasks CLI ${distribution} publishes agent cards in channels, topics and flat DMs`, async (t) => {
    const f = await fixture(t, distribution);
    const { run, success } = f;
    const count = async () => ({
      tasks: f.db.prepare('SELECT COUNT(*) AS n FROM workspace_tasks').get().n,
      messages: f.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n,
    });
    const card = (saved, threadId, rootId) => {
      assert.equal(saved.message.sender_id, f.agent.principal.id);
      assert.equal(saved.message.thread_id, threadId);
      assert.equal(saved.message.type, 'json');
      assert.equal(saved.message.content.kind, 'task');
      assert.equal(saved.message.content.task_id, saved.task.id);
      assert.equal(saved.message.reply_to, rootId);
      assert.equal(saved.message.topic_root_id, rootId);
    };
    const topArgs = [
      'task-create',
      'Plan the next step',
      '--thread',
      'thr_team',
      '--post',
      '--idempotency-key',
      'cli-top-card',
    ];
    const top = await success(topArgs);
    card(top, 'thr_team');
    const beforeTopRetry = await count(),
      topRetry = await success(topArgs);
    assert.equal(topRetry.replayed, true);
    assert.equal(topRetry.message.id, top.message.id);
    assert.equal(topRetry.task.id, top.task.id);
    assert.deepEqual(await count(), beforeTopRetry);

    assert.equal(top.message.requires_recipients, true);
    const quiet = await run(['reply', top.message.id, 'Unspecified audience']);
    assert.equal(quiet.code, 1);
    assert.match(quiet.stderr, /Choose recipients/);
    assert.deepEqual(await count(), beforeTopRetry);
    const discussion = await success([
      'reply',
      top.message.id,
      '--all',
      'Please check the options and keep the result here.',
    ]);
    const brief = join(f.directory, 'task brief.md'),
      text = 'Keep $literal, `code` and $(text)\nwith its original line breaks.\n';
    await writeFile(brief, text);
    const replyArgs = [
      'task-create',
      'Check the options',
      '--thread',
      'thr_team',
      '--post',
      '--reply-to',
      discussion.message.id,
      '--source-message',
      discussion.message.id,
      '--body-file',
      brief,
      '--requested-to',
      f.owner.principal.id,
      '--due-at',
      '2026-12-03T17:30:00-08:00',
      '--due-timezone',
      'America/Los_Angeles',
      '--idempotency-key',
      'cli-topic-card',
    ];
    const reply = await success(replyArgs);
    card(reply, 'thr_team', top.message.id);
    assert.equal(reply.task.source_message_id, discussion.message.id);
    assert.equal(reply.task.description, text);
    assert.equal(reply.task.requested_to, f.owner.principal.id);
    assert.equal(reply.task.due_at, '2026-12-04T01:30:00.000Z');
    assert.equal(reply.task.due_timezone, 'America/Los_Angeles');
    assert.deepEqual(reply.message.mentions, [f.owner.principal.id]);
    const beforeRetry = await count(),
      retry = await success(replyArgs);
    assert.equal(retry.replayed, true);
    assert.equal(retry.message.id, reply.message.id);
    assert.equal(retry.task.id, reply.task.id);
    assert.deepEqual(
      await count(),
      beforeRetry,
      'exact CLI retry creates neither another task nor another card',
    );
    const fromSource = await success([
      'task-create',
      'Follow up in the source topic',
      '--thread',
      'thr_team',
      '--post',
      '--source-message',
      discussion.message.id,
    ]);
    card(fromSource, 'thr_team', top.message.id);

    const direct = (
      await f.api('/threads', f.agent.token.token, {
        kind: 'direct',
        members: [f.owner.principal.id],
      })
    ).thread;
    const dm = await success(['send', direct.id, 'Please check this privately.']);
    const directCard = await success([
      'task-create',
      'Private follow-up',
      '--thread',
      direct.id,
      '--post',
      '--reply-to',
      dm.message.id,
      '--source-message',
      dm.message.id,
    ]);
    card(directCard, direct.id);
    assert.equal(
      directCard.task.source_message_id,
      dm.message.id,
      'DM card retains its source without creating a nested thread',
    );
  });

for (const distribution of distributions)
  test(`Compact interfaces CLI ${distribution} keeps receipts, errors and inbox controls machine-readable`, async (t) => {
    const f = await fixture(t, distribution);
    const { run, success } = f;
    const description = 'Keep every source in the full read. '.repeat(200);
    const create = [
      'task-create',
      'Focused task',
      '--requested-to',
      f.agent.principal.id,
      '--body-stdin',
      '--idempotency-key',
      'small-task',
    ];
    const output = await run([...create, '--compact'], { input: description });
    assert.equal(output.code, 0, output.stderr);
    assert.equal(output.stdout.trim().split('\n').length, 1);
    let current = JSON.parse(output.stdout).task;
    const id = current.id;
    assert.equal(current.description, undefined);
    assert.equal(current.description_excerpt, undefined);
    const full = await success(create, { input: description });
    assert.equal(full.replayed, true);
    assert.equal(full.task.description, description);
    const read = await success(['task', id, '--compact']);
    assert.equal(read.task.description_excerpt.length, 240);
    assert.equal(read.task.description, undefined);
    assert.equal((await success(['tasks', '--compact'])).items[0].id, id);
    current = (await success(['task-accept', id, '--revision', '1', '--compact'])).task;
    const finish = [
      'task-complete',
      id,
      '--revision',
      String(current.revision),
      '--body-stdin',
      '--idempotency-key',
      'small-finish',
      '--compact',
    ];
    const lost = await run(finish, { input: 'All sources reconciled.', loseResponse: true });
    assert.equal(lost.code, 1);
    assert.equal(lost.stdout, '');
    const uncertain = JSON.parse(lost.stderr);
    assert.equal(uncertain.error.delivery_uncertain, true);
    assert.equal(uncertain.error.idempotency_key, 'small-finish');
    assert.match(uncertain.error.retry, /original revision/);
    const finished = await success(finish, { input: 'All sources reconciled.' });
    assert.equal(finished.replayed, true);
    assert.equal(finished.task.result, undefined);
    assert.equal(
      (await success(['task-revision', id, String(finished.task.revision), '--compact'])).task
        .result_excerpt,
      'All sources reconciled.',
    );
    const conflict = await run([
      'task-edit',
      id,
      '--revision',
      '1',
      '--title',
      'Stale',
      '--compact',
    ]);
    assert.equal(conflict.code, 1);
    assert.equal(conflict.stdout, '');
    assert.equal(JSON.parse(conflict.stderr).error.current_revision, finished.task.revision);
    const normal = await success(['inbox', '--page', '--reaction-after', '0', '--compact']);
    const reduced = await success([
      'inbox',
      '--page',
      '--reaction-after',
      '0',
      '--no-updates',
      '--compact',
    ]);
    const { task_updates, ...messageState } = normal;
    assert.ok(task_updates);
    assert.deepEqual(reduced, messageState);
    const check = await success(['coordination', 'check']);
    assert.equal(typeof check.client.version, 'string');
    assert.equal(typeof check.client.update_available, 'boolean');
    assert.equal((await f.requests()).at(-1).path, '/api/v1/coordination/version');
    const count = (await f.requests()).length;
    const bad = await run([
      'task-create',
      'Wrong assignment',
      '--requested-to',
      'any',
      '--compact',
    ]);
    assert.equal(bad.code, 1);
    assert.match(JSON.parse(bad.stderr).error.message, /--any-agent/);
    const ack = await run(['inbox', 'ack', 'msg_fake', '--compact']);
    assert.equal(ack.code, 1);
    assert.match(JSON.parse(ack.stderr).error.message, /Use ack MESSAGE_ID/);
    assert.equal(
      (await f.requests()).length,
      count,
      'local guidance fails before sending an invalid request',
    );
    for (const request of await f.requests()) {
      if (request.body && request.path.startsWith('/api/v1/tasks'))
        assert.equal(Object.hasOwn(request.body, 'compact'), false);
    }
    assert.equal(
      f.db.prepare('SELECT COUNT(*) AS n FROM deliveries WHERE acked_at IS NOT NULL').get().n,
      0,
    );
  });
