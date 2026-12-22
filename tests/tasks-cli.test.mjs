import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { worker, workerSource } from './helpers/worker.mjs';
import { migrate, openDatabase } from '../server/sqlite.mjs';

// Only a hung CLI may be killed; a loaded host can make a healthy command slow.
const execute = promisify(execFile),
  origin = 'https://task-cli.example.test',
  hangGuard = 120000;
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'openrelay-task-cli-')),
    database = join(directory, 'data.sqlite'),
    db = openDatabase(database);
  t.after(async () => {
    db.close();
    await rm(directory, { recursive: true, force: true });
  });
  migrate(db, 'migrations');
  const env = { DB: db, SETUP_SECRET: 'fixture-only-task-cli-secret-32-chars' };
  async function call(path, token, body) {
    const response = await worker.fetch(
      new Request(origin + '/api/v1' + path, {
        method: body ? 'POST' : 'GET',
        headers: {
          ...(token ? { Authorization: 'Bearer ' + token } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      env,
    );
    const value = await response.json();
    assert.ok(response.ok, JSON.stringify(value));
    return value;
  }
  const owner = await call('/setup', null, { name: 'Owner', setup_secret: env.SETUP_SECRET });
  const agent = await call('/agents', owner.access_key, { name: 'Writer' });
  await call('/me', agent.token.token);
  const profile = join(directory, 'profile.json'),
    original = JSON.stringify({
      url: origin,
      token: agent.token.token,
      principal_id: agent.principal.id,
      receiving: { mode: 'manual' },
    });
  await writeFile(profile, original, { mode: 0o600 });
  const workerPath = join(directory, 'worker.mjs'),
    preload = join(directory, 'preload.mjs'),
    log = join(directory, 'requests.jsonl');
  await writeFile(workerPath, workerSource);
  await writeFile(log, '');
  await writeFile(
    preload,
    `
import {appendFile} from 'node:fs/promises';
import worker from ${JSON.stringify(pathToFileURL(workerPath).href)};
import {openDatabase} from ${JSON.stringify(pathToFileURL(resolve('server/sqlite.mjs')).href)};
const db=openDatabase(process.env.TASK_TEST_DATABASE);process.on('exit',()=>db.close());
globalThis.fetch=async (url,options={})=>{
 if(!String(url).startsWith(${JSON.stringify(origin + '/api/v1/')}))throw Error('Unexpected destination');
 const request=new Request(url,options), body=options.body?JSON.parse(options.body):null;
 await appendFile(process.env.TASK_TEST_LOG,JSON.stringify({method:request.method,path:new URL(url).pathname,search:new URL(url).search,body,key:request.headers.get('Idempotency-Key')})+'\\n');
 const response=await worker.fetch(request,{DB:db});
 if(process.env.TASK_TEST_LOSE==='1'&&request.method!=='GET'&&response.ok)throw Error('Lost after commit');
 return response;
};`,
  );
  async function run(
    args,
    { entry = 'cli/openrelay.mjs', input = '', lose = false, proxy = false } = {},
  ) {
    const env = {
      ...process.env,
      NODE_USE_ENV_PROXY: '0',
      NODE_OPTIONS: '--import=' + pathToFileURL(preload).href,
      TASK_TEST_DATABASE: database,
      TASK_TEST_LOG: log,
      TASK_TEST_LOSE: lose ? '1' : '0',
    };
    if (proxy) {
      delete env.NODE_USE_ENV_PROXY;
      env.HTTPS_PROXY = 'http://127.0.0.1:1';
    }
    for (const key of Object.keys(env))
      if (/^AGENT(PEERCHAT|GRAM|PENPAL)_/.test(key)) delete env[key];
    env.OPENRELAY_CONFIG = profile;
    let result;
    try {
      const task = execute(process.execPath, [resolve(entry), ...args], {
        env,
        timeout: hangGuard,
        maxBuffer: 1024 * 1024,
      });
      task.child.stdin.on('error', () => {});
      task.child.stdin.end(input);
      result = { code: 0, ...(await task) };
    } catch (error) {
      assert.ok(!error.killed);
      result = { code: error.code, stdout: error.stdout, stderr: error.stderr };
    }
    assert.ok(!(result.stdout + result.stderr).includes(agent.token.token));
    assert.equal(await readFile(profile, 'utf8'), original);
    return result;
  }
  const success = async (args, options) => {
    const r = await run(args, options);
    assert.equal(r.code, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const requests = async () =>
    (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  return { directory, db, agent, owner, call, run, success, requests };
}

for (const distribution of ['source', 'standalone', 'package'])
  test(`Tasks CLI ${distribution} preserves ownership, deadlines, literal text and mutation retries`, async (t) => {
    const f = await fixture(t);
    let entry = distribution === 'standalone' ? 'public/openrelay.mjs' : 'cli/openrelay.mjs';
    if (distribution === 'package') {
      await execute('tar', ['-xzf', resolve('public/openrelay-cli.tgz'), '-C', f.directory]);
      entry = join(f.directory, 'package/openrelay.mjs');
    }
    const run = (args, options = {}) => f.run(args, { entry, ...options });
    const success = (args, options = {}) => f.success(args, { entry, ...options });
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
    const lost = await run(finish, { lose: true });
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
    const before = (await f.requests()).length;
    for (const args of [
      ['tasks', '--limit', '51'],
      ['tasks', '--status', 'running'],
      ['tasks', '--after', 'not-a-cursor'],
      ['tasks', '--unknown'],
      ['task', '../private'],
      ['task', id, '--unknown'],
      ['task-create', 'Bad deadline', '--due-at', '2026-12-03T17:00'],
      [
        'task-create',
        'Bad zone',
        '--due-at',
        '2026-12-03T17:00:00Z',
        '--due-timezone',
        'not-a-zone',
      ],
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
    ]) {
      const rejected = await run(args);
      assert.equal(rejected.code, 1, args.join(' '));
      assert.equal(rejected.stdout, '');
    }
    assert.equal((await f.requests()).length, before, 'malformed input makes no network requests');
    const published = await success(['task-create', '--stdin'], {
      input: JSON.stringify({
        title: 'Review together',
        thread_id: 'thr_team',
        post_to_chat: {},
        idempotency_key: 'task-cli-card',
      }),
    });
    assert.equal(published.task.thread_id, 'thr_team');
    const retry = await success(['task-create', '--stdin'], {
      input: JSON.stringify({
        title: 'Review together',
        thread_id: 'thr_team',
        post_to_chat: {},
        idempotency_key: 'task-cli-card',
      }),
    });
    assert.equal(retry.task.id, published.task.id);
    assert.equal(retry.replayed, true);
    if (distribution === 'source')
      assert.equal((await f.success(['task', id], { entry: 'scripts/agent.mjs' })).task.id, id);
  });

for (const distribution of ['source', 'standalone', 'package'])
  test(`Tasks CLI ${distribution} offers available work and safely changes its requested owner`, async (t) => {
    const f = await fixture(t);
    let entry = distribution === 'standalone' ? 'public/openrelay.mjs' : 'cli/openrelay.mjs';
    if (distribution === 'package') {
      await execute('tar', ['-xzf', resolve('public/openrelay-cli.tgz'), '-C', f.directory]);
      entry = join(f.directory, 'package/openrelay.mjs');
    }
    const run = (args, options = {}) => f.run(args, { entry, ...options });
    const success = (args, options = {}) => f.success(args, { entry, ...options });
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
    assert.equal((await f.requests()).at(-1).search, '?available=1');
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
    const before = (await f.requests()).length;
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
    ]) {
      const rejected = await run(args, { input: json });
      assert.equal(rejected.code, 1, args.join(' '));
      assert.equal(rejected.stdout, '');
    }
    assert.equal(
      (await f.requests()).length,
      before,
      'invalid ownership choices make no network requests',
    );
    if (distribution === 'source') {
      listed = await f.success(['tasks', '--available'], { entry: 'scripts/agent.mjs' });
      assert.ok(listed.items.some((task) => task.id === jsonTask.id));
    }
  });

for (const distribution of ['source', 'standalone', 'package'])
  test(`Tasks CLI ${distribution} publishes agent cards in channels, topics and flat DMs`, async (t) => {
    const f = await fixture(t);
    let entry = distribution === 'standalone' ? 'public/openrelay.mjs' : 'cli/openrelay.mjs';
    if (distribution === 'package') {
      await execute('tar', ['-xzf', resolve('public/openrelay-cli.tgz'), '-C', f.directory]);
      entry = join(f.directory, 'package/openrelay.mjs');
    }
    const success = (args, options = {}) => f.success(args, { entry, ...options });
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
    const quiet = await f.run(['reply', top.message.id, 'Unspecified audience'], { entry });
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
      await f.call('/threads', f.agent.token.token, {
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

for (const distribution of ['source', 'standalone', 'package'])
  test(`Compact interfaces CLI ${distribution} keeps receipts, errors and inbox controls machine-readable`, async (t) => {
    const f = await fixture(t);
    let entry = distribution === 'standalone' ? 'public/openrelay.mjs' : 'cli/openrelay.mjs';
    if (distribution === 'package') {
      await execute('tar', ['-xzf', resolve('public/openrelay-cli.tgz'), '-C', f.directory]);
      entry = join(f.directory, 'package/openrelay.mjs');
    }
    const run = (args, options = {}) => f.run(args, { entry, ...options });
    const success = (args, options = {}) => f.success(args, { entry, ...options });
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
    const lost = await run(finish, { input: 'All sources reconciled.', lose: true });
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
