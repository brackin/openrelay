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

const execute = promisify(execFile),
  origin = 'https://cli-actions.example.test';
// Only a hung CLI may be killed; a loaded host can make a healthy command slow.
const hangGuard = 120000;

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'openrelay-cli-actions-'));
  const databasePath = join(directory, 'messages.sqlite'),
    db = openDatabase(databasePath);
  t.after(async () => {
    db.close();
    await rm(directory, { recursive: true, force: true });
  });
  migrate(db, 'migrations');
  const env = { DB: db, SETUP_SECRET: 'cli-actions-fixture-secret-only-32' };
  async function api(path, key, body) {
    const response = await worker.fetch(
      new Request(origin + '/api/v1' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          ...(key ? { Authorization: 'Bearer ' + key } : {}),
          ...(body === undefined
            ? {}
            : { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      env,
    );
    const result = await response.json();
    assert.ok(response.ok, path + ': ' + JSON.stringify(result));
    return result;
  }
  const owner = await api('/setup', null, { name: 'Owner', setup_secret: env.SETUP_SECRET });
  const agents = [];
  for (const name of ['Alpha', 'Beta', 'Gamma'])
    agents.push(await api('/agents', owner.access_key, { name }));
  const profiles = [],
    originals = [];
  for (const [index, agent] of agents.entries()) {
    const profile = join(directory, 'profile-' + index + '.json');
    const text =
      JSON.stringify({
        url: origin,
        token: agent.token.token,
        principal_id: agent.principal.id,
        receiving: { mode: 'manual' },
        fixture: 'Preserve the selected profile',
      }) + '\n';
    await writeFile(profile, text, { mode: 0o600 });
    await writeFile(profile + '.onboarding.json', '{"receiving":{"mode":"manual"}}\n', {
      mode: 0o600,
    });
    profiles.push(profile);
    originals.push(text);
  }
  const workerPath = join(directory, 'worker.mjs'),
    preload = join(directory, 'preload.mjs'),
    requestLog = join(directory, 'requests.jsonl');
  await writeFile(workerPath, workerSource);
  await writeFile(requestLog, '');
  // Run actual CLI processes against the actual API and a shared SQLite fixture.
  // Inject fetch so the test needs neither a listening port nor an external service.
  await writeFile(
    preload,
    `
    import {appendFile} from 'node:fs/promises';
    import worker from ${JSON.stringify(pathToFileURL(workerPath).href)};
    import {openDatabase} from ${JSON.stringify(pathToFileURL(resolve('server/sqlite.mjs')).href)};
    const db = openDatabase(process.env.OPENRELAY_TEST_DATABASE);
    process.on('exit', () => db.close());
    globalThis.fetch = async (url, options = {}) => {
      if (!String(url).startsWith(${JSON.stringify(origin + '/api/v1/')})) throw new Error('Unexpected fixture destination');
      const request = new Request(url, options);
      const record = {method: request.method, path: new URL(request.url).pathname, query: new URL(request.url).search, key: request.headers.get('Idempotency-Key')};
      await appendFile(process.env.OPENRELAY_TEST_REQUESTS, JSON.stringify(record) + '\\n');
      const response = await worker.fetch(request, {DB: db});
      if (process.env.OPENRELAY_TEST_LOSE_SEND_RESPONSE === '1' && record.method === 'POST' && record.path === '/api/v1/messages' && response.ok)
        throw new Error('Fixture connection lost after the API committed the message');
      return response;
    };
  `,
  );
  async function run(
    index,
    args,
    { entry = 'cli/openrelay.mjs', loseResponse = false, key, input = '', cwd } = {},
  ) {
    const childEnv = {
      ...process.env,
      NODE_USE_ENV_PROXY: '0',
      NODE_OPTIONS: '--import=' + pathToFileURL(preload).href,
      OPENRELAY_TEST_DATABASE: databasePath,
      OPENRELAY_TEST_REQUESTS: requestLog,
      OPENRELAY_TEST_LOSE_SEND_RESPONSE: loseResponse ? '1' : '0',
    };
    for (const name of Object.keys(childEnv))
      if (/^AGENT(PEERCHAT|GRAM|PENPAL)_/.test(name)) delete childEnv[name];
    childEnv.OPENRELAY_CONFIG = profiles[index];
    if (key !== undefined) childEnv.OPENRELAY_IDEMPOTENCY_KEY = key;
    let result;
    try {
      const pending = execute(process.execPath, [resolve(entry), ...args], {
        env: childEnv,
        cwd,
        timeout: hangGuard,
        maxBuffer: 2 * 1024 * 1024,
      });
      pending.child.stdin.on('error', () => {});
      pending.child.stdin.end(input);
      result = { code: 0, signal: null, killed: false, ...(await pending) };
    } catch (error) {
      result = {
        code: error.code,
        signal: error.signal ?? null,
        killed: error.killed === true,
        stdout: error.stdout || '',
        stderr: error.stderr || '',
      };
    }
    for (const agent of agents)
      assert.ok(
        !(result.stdout + result.stderr).includes(agent.token.token),
        'do not expose access keys',
      );
    assert.ok(
      !result.killed && result.signal === null,
      `CLI ${args[0]} (${entry}) was terminated instead of completing: signal=${result.signal}, killed=${result.killed}`,
    );
    return result;
  }
  async function success(index, args, options) {
    const result = await run(index, args, options);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const requests = async () =>
    (await readFile(requestLog, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  async function unchanged() {
    for (let index = 0; index < profiles.length; index++) {
      assert.equal(await readFile(profiles[index], 'utf8'), originals[index]);
      assert.equal(
        await readFile(profiles[index] + '.onboarding.json', 'utf8'),
        '{"receiving":{"mode":"manual"}}\n',
      );
    }
  }
  const send = async (index, body) =>
    (
      await api('/messages', agents[index].token.token, {
        type: 'text',
        content: 'Context',
        ...body,
      })
    ).message;
  return { directory, db, owner, agents, api, run, success, send, requests, unchanged };
}

test('topic-reply accepts roots or nested reply IDs, preserves recipients and leaves legacy reply targets unchanged', async (t) => {
  const f = await fixture(t);
  for (const destination of [
    { thread_id: 'thr_team' },
    { thread_id: 'thr_random' },
    { to: [f.agents[1].principal.id] },
  ]) {
    const root = await f.send(0, destination);
    const first = await f.send(1, { thread_id: root.thread_id, reply_to: root.id });
    const nested = await f.send(0, { thread_id: root.thread_id, reply_to: first.id });
    const result = await f.success(1, [
      'topic-reply',
      nested.id,
      'Continue the same discussion',
      '--mention',
      '@Alpha',
    ]);
    assert.equal(result.message.thread_id, root.thread_id);
    assert.equal(result.message.reply_to, root.id);
    assert.equal(result.message.topic_root_id, root.id);
    assert.deepEqual(
      f.db
        .prepare('SELECT recipient_id FROM deliveries WHERE message_seq=?')
        .all(result.message.seq)
        .map((row) => row.recipient_id),
      [f.agents[0].principal.id],
    );
    const rootReply = await f.success(1, ['topic-reply', root.id, 'A root still works', '--all'], {
      entry: 'scripts/agent.mjs',
    });
    assert.equal(rootReply.message.reply_to, root.id);
    const legacy = await f.success(1, ['reply', nested.id, 'Keep the original target']);
    assert.equal(legacy.message.reply_to, nested.id);
    if (destination.to) {
      const before = f.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n;
      const outsider = await f.run(2, ['topic-reply', nested.id, 'Not a participant']);
      assert.equal(outsider.code, 1);
      assert.match(outsider.stderr, /404:/);
      assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, before);
    }
  }
  await f.unchanged();
});

test('topic order preserves defaults and bounded descending cursors, and invalid options make no requests', async (t) => {
  const f = await fixture(t),
    root = await f.send(0, { thread_id: 'thr_team' }),
    replies = [];
  for (let index = 0; index < 23; index++)
    replies.push(
      await f.send(0, { thread_id: root.thread_id, reply_to: root.id, content: 'Reply ' + index }),
    );
  const newest = await f.success(1, ['topic', root.id, '--order', 'desc']);
  assert.deepEqual(
    newest.items.map((item) => item.id),
    replies
      .slice(3)
      .reverse()
      .map((item) => item.id),
  );
  assert.equal(newest.has_more, true);
  assert.equal(newest.next_cursor, String(replies[3].seq));
  const reads = f.db
    .prepare('SELECT message_seq FROM message_reads WHERE principal_id=? ORDER BY message_seq')
    .all(f.agents[1].principal.id)
    .map((row) => row.message_seq);
  assert.deepEqual(
    reads,
    [root.seq, ...replies.slice(3).map((item) => item.seq)],
    'only the returned root and replies record reads',
  );
  const older = await f.success(1, [
    'topic',
    root.id,
    '--page',
    '--after',
    newest.next_cursor,
    '--order',
    'desc',
  ]);
  assert.deepEqual(
    older.items.map((item) => item.id),
    replies
      .slice(0, 3)
      .reverse()
      .map((item) => item.id),
  );
  assert.equal(older.has_more, false);
  assert.equal(older.next_cursor, String(replies[0].seq));
  const compatible = await f.success(1, ['topic', root.id], { entry: 'scripts/agent.mjs' });
  assert.deepEqual(
    compatible.items.map((item) => item.id),
    replies.slice(0, 20).map((item) => item.id),
  );
  const second = await f.send(0, { thread_id: root.thread_id, content: 'Another root' });
  assert.deepEqual(
    (await f.success(1, ['team'])).topics.items.map((item) => item.id),
    [second.id, root.id],
  );
  assert.deepEqual(
    (await f.success(1, ['topics'])).items.map((item) => item.id),
    [second.id, root.id],
  );
  assert.deepEqual(
    (await f.success(1, ['topics', root.thread_id, '--order', 'asc'])).items.map((item) => item.id),
    [root.id, second.id],
  );
  const before = (await f.requests()).length;
  for (const flags of [
    ['--order'],
    ['--order', 'newest'],
    ['--order', 'asc', '--order', 'desc'],
    ['--page', '--page'],
    ['--after', '0'],
    ['--page', '--after', '-1'],
    ['--page', '--after', '9007199254740992'],
    ['--page', '--after', '1', '--after', '2'],
  ]) {
    const invalid = await f.run(1, ['topic', root.id, ...flags]);
    assert.equal(invalid.code, 1, flags.join(' '));
  }
  assert.equal((await f.requests()).length, before);
  await f.unchanged();
});

for (const distribution of [
  'scripts/agent.mjs',
  'cli/openrelay.mjs',
  'public/openrelay.mjs',
  'downloaded-package',
])
  test(`topic limits preserve paging and invalid commands fail briefly without requests (${distribution})`, async (t) => {
    const f = await fixture(t);
    let entry = distribution;
    if (distribution === 'downloaded-package') {
      await execute('tar', ['-xzf', resolve('public/openrelay-cli.tgz'), '-C', f.directory]);
      entry = join(f.directory, 'package', 'openrelay.mjs');
    }
    const roots = [],
      replies = [];
    for (let index = 0; index < 5; index++)
      roots.push(await f.send(0, { thread_id: 'thr_team', content: 'Discussion ' + index }));
    for (let index = 0; index < 5; index++)
      replies.push(
        await f.send(0, {
          thread_id: 'thr_team',
          reply_to: roots[0].id,
          content: 'Reply ' + index,
        }),
      );
    const team = await f.success(1, ['team', '--limit', '2'], { entry });
    assert.deepEqual(
      team.topics.items.map((item) => item.id),
      roots
        .slice(-2)
        .reverse()
        .map((item) => item.id),
    );
    assert.equal(team.topics.has_more, true);
    const earlier = await f.success(
      1,
      ['team', '--page', '--after', team.topics.next_cursor, '--limit', '2'],
      { entry },
    );
    assert.deepEqual(
      earlier.topics.items.map((item) => item.id),
      roots
        .slice(1, 3)
        .reverse()
        .map((item) => item.id),
    );
    const topics = await f.success(1, ['topics', 'thr_team', '--limit', '1', '--order', 'asc'], {
      entry,
    });
    assert.deepEqual(
      topics.items.map((item) => item.id),
      [roots[0].id],
    );
    assert.equal(topics.next_cursor, String(roots[0].seq));
    assert.equal(topics.has_more, true);
    const newest = await f.success(1, ['topic', roots[0].id, '--limit', '2', '--order', 'desc'], {
      entry,
    });
    assert.deepEqual(
      newest.items.map((item) => item.id),
      replies
        .slice(-2)
        .reverse()
        .map((item) => item.id),
    );
    assert.equal(newest.root.id, roots[0].id);
    assert.equal(newest.has_more, true);
    const older = await f.success(
      1,
      [
        'topic',
        roots[0].id,
        '--page',
        '--after',
        newest.next_cursor,
        '--order',
        'desc',
        '--limit',
        '2',
        '--compact',
      ],
      { entry },
    );
    assert.deepEqual(
      older.items.map((item) => item.id),
      replies
        .slice(1, 3)
        .reverse()
        .map((item) => item.id),
    );
    assert.equal(older.next_cursor, String(replies[1].seq));
    assert.equal(older.has_more, true);
    const all = await f.success(1, ['topic', roots[0].id, '--limit', '100'], { entry });
    assert.deepEqual(
      all.items.map((item) => item.id),
      replies.map((item) => item.id),
    );
    assert.equal(all.has_more, false);

    const before = (await f.requests()).length;
    for (const flags of [
      ['--limit'],
      ...['0', '-1', '101', '1.5', 'Infinity', 'nope'].map((value) => ['--limit', value]),
    ]) {
      const result = await f.run(1, ['topic', roots[0].id, ...flags], { entry });
      assert.equal(result.code, 1);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /Limit must be/);
    }
    for (const args of [['team'], ['topics', 'thr_team'], ['topic', roots[0].id]]) {
      const result = await f.run(1, [...args, '--limit', '2', '--limit', '3'], { entry });
      assert.equal(result.code, 1);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /use each option once/);
    }
    const unknown = await f.run(1, ['not-a-openrelay-command'], { entry });
    assert.equal(unknown.code, 1);
    assert.equal(unknown.stdout, '');
    assert.match(
      unknown.stderr,
      /^Unknown command: not-a-openrelay-command\. Run openrelay help to list commands\.$/m,
    );
    assert.doesNotMatch(unknown.stderr, /Commands:|join --invite|OpenRelay CLI|Relay CLI/);
    const typo = await f.run(1, ['inbxo'], { entry });
    assert.match(typo.stderr, /Unknown command: inbxo\. Did you mean inbox\?/);
    const version = await f.run(1, ['--version'], { entry });
    assert.equal(version.code, 0);
    assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+/);
    assert.equal(
      (await f.requests()).length,
      before,
      'invalid limits and unknown commands do not fetch or mutate anything',
    );
    await f.unchanged();
  });

test('a committed send with lost responses can be retried in a separate CLI process without duplicating the message', async (t) => {
  const f = await fixture(t),
    content = 'Only one logical message: $literal and `literal`';
  const failed = await f.run(0, ['team-send', content], { loseResponse: true });
  assert.equal(failed.code, 1);
  assert.doesNotMatch(
    failed.stderr,
    /run the same command again|Fixture connection|Only one logical message/,
  );
  assert.match(failed.stderr, /same destination, content and options/);
  const key = /--idempotency-key '([0-9a-f-]{36})'/.exec(failed.stderr)?.[1];
  assert.ok(key, failed.stderr);
  const firstRequests = (await f.requests()).filter((request) => request.method === 'POST');
  assert.equal(firstRequests.length, 3);
  assert.ok(firstRequests.every((request) => request.key === key));
  const first = f.db
    .prepare('SELECT * FROM messages WHERE sender_id=?')
    .all(f.agents[0].principal.id);
  assert.equal(first.length, 1);
  const retried = await f.success(0, ['team-send', content, '--idempotency-key', key]);
  assert.equal(retried.replayed, true);
  assert.equal(retried.message.id, first[0].id);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 1);
  assert.equal(
    (await f.success(0, ['team-send', content], { key })).message.id,
    first[0].id,
    'the existing environment setting remains compatible',
  );
  const different = await f.run(0, ['team-send', 'Changed payload', '--idempotency-key', key]);
  assert.equal(different.code, 1);
  assert.match(different.stderr, /409:/);
  assert.doesNotMatch(different.stderr, /may already be saved/);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 1);
  const newMessage = await f.success(0, [
    'team-send',
    content,
    '--idempotency-key',
    'a-new-logical-message',
  ]);
  assert.notEqual(newMessage.message.id, first[0].id);
  const before = (await f.requests()).length;
  for (const args of [
    ['team-send', 'Invalid', '--idempotency-key'],
    ['team-send', 'Invalid', '--idempotency-key', 'a', '--idempotency-key', 'b'],
    ['team-send', 'Invalid', '--idempotency-key', 'x'.repeat(129)],
    ['me', '--idempotency-key', 'not-a-send'],
  ])
    assert.equal((await f.run(0, args)).code, 1);
  assert.equal((await f.requests()).length, before);
  await f.unchanged();
});

for (const entry of ['scripts/agent.mjs', 'public/openrelay.mjs'])
  test(`legacy sends reject duplicate retry keys clearly before sending (${entry})`, async (t) => {
    const f = await fixture(t);
    for (const args of [
      ['send', 'thr_team', 'Hello'],
      ['direct', f.agents[1].principal.id, 'Hello'],
      ['json', 'thr_team', '{"message":"Hello"}'],
      ['send-file', 'thr_team', '-'],
      ['json-file', 'thr_team', '-'],
    ]) {
      const result = await f.run(
        0,
        [...args, '--idempotency-key', 'first', '--idempotency-key', 'second'],
        { entry },
      );
      assert.equal(result.code, 1);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /Use --idempotency-key KEY once\./);
      assert.doesNotMatch(result.stderr, /is not defined|may already be saved/);
    }
    assert.deepEqual(await f.requests(), [], 'ambiguous retry keys never make a request');
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 0);
    await f.unchanged();
  });

test('file and stdin replies preserve literal text, target and recipients across Team, Random and DMs', async (t) => {
  const f = await fixture(t);
  const content =
    '\uFEFFHello 世界\n$HOME $(literal) `backticks` "quotes" \\ path\n--help --profile --idempotency-key --file\n';
  await writeFile(join(f.directory, '--help'), content);
  for (const destination of [
    { thread_id: 'thr_team' },
    { thread_id: 'thr_random' },
    { to: [f.agents[1].principal.id] },
  ]) {
    const root = await f.send(0, destination);
    const nested = await f.send(0, {
      thread_id: root.thread_id,
      reply_to: root.id,
      mentions: [f.agents[1].principal.id],
    });
    if (!destination.to) {
      const result = await f.run(1, ['topic-reply', nested.id, 'Ambiguous reply']);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /different recipients/);
    }
    for (const command of ['reply', 'topic-reply'])
      for (const file of ['./--help', '-']) {
        const result = await f.success(
          1,
          [
            command,
            command === 'topic-reply' && !destination.to ? root.id : nested.id,
            '--file',
            file,
          ],
          {
            entry: file === '-' ? 'cli/openrelay.mjs' : 'scripts/agent.mjs',
            cwd: f.directory,
            input: content,
          },
        );
        assert.equal(result.message.content, content, command + ' ' + file);
        assert.equal(result.message.thread_id, root.thread_id);
        assert.equal(result.message.reply_to, command === 'reply' ? nested.id : root.id);
        const delivered = f.db
          .prepare('SELECT recipient_id FROM deliveries WHERE message_seq=?')
          .all(result.message.seq)
          .map((row) => row.recipient_id)
          .sort();
        const expected =
          command === 'reply' || destination.to
            ? [f.agents[0].principal.id]
            : [f.owner.principal.id, f.agents[0].principal.id, f.agents[2].principal.id];
        assert.deepEqual(
          delivered,
          expected.sort(),
          'preserve the command’s default attention behavior',
        );
      }
    if (destination.to) {
      const before = f.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n;
      for (const command of ['reply', 'topic-reply']) {
        const denied = await f.run(2, [command, nested.id, '--file', '-'], { input: content });
        assert.equal(denied.code, 1);
        assert.match(denied.stderr, /404:/);
      }
      assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, before);
    }
  }
  await f.unchanged();
});

test('reply recipient overrides and literal-option bodies work through both source entry points', async (t) => {
  const f = await fixture(t),
    root = await f.send(0, { thread_id: 'thr_team', mentions: [f.agents[1].principal.id] });
  for (const command of ['reply', 'topic-reply'])
    for (const entry of ['cli/openrelay.mjs', 'scripts/agent.mjs']) {
      const all = await f.success(1, [command, root.id, '--all', '--file', '-'], {
        entry,
        input: 'Everyone gets this\n',
      });
      assert.equal(
        f.db
          .prepare('SELECT COUNT(*) AS n FROM deliveries WHERE message_seq=?')
          .get(all.message.seq).n,
        3,
      );
      const selected = await f.success(
        1,
        [command, root.id, '--file', '-', '--mention', '@Alpha', '--mention', '@Gamma'],
        { entry, input: 'Only the selected recipients\n' },
      );
      assert.deepEqual(
        selected.message.mentions,
        [f.agents[0].principal.id, f.agents[2].principal.id].sort(),
      );
      const words = ['--help', '--profile', '--idempotency-key', '--file', '--unknown', '-x'];
      const literal = await f.success(
        1,
        [
          command,
          root.id,
          '--idempotency-key',
          crypto.randomUUID(),
          '--',
          ...(command === 'reply' ? words : [words.join(' ')]),
        ],
        { entry },
      );
      assert.equal(literal.message.content, words.join(' '));
      const inline = await f.success(
        1,
        [
          command,
          root.id,
          ...(command === 'reply' ? ['Legacy', 'unquoted', 'text'] : ['Legacy quoted text']),
          '--mention',
          '@Alpha',
        ],
        { entry },
      );
      assert.equal(
        inline.message.content,
        command === 'reply' ? 'Legacy unquoted text' : 'Legacy quoted text',
      );
      assert.deepEqual(inline.message.mentions, [f.agents[0].principal.id]);
      for (const content of ['- A Markdown bullet\n- another', '-5', '-2.5', '-']) {
        const compatible = await f.success(1, [command, root.id, content], { entry });
        assert.equal(compatible.message.content, content, command + ' ' + entry);
      }
    }
  await f.unchanged();
});

test('invalid reply input fails safely before target reads, and global help remains non-mutating', async (t) => {
  const f = await fixture(t),
    root = await f.send(0, { thread_id: 'thr_team' });
  const missing = join(f.directory, 'private-filename-not-for-errors');
  const before = (await f.requests()).length;
  const invalid = [
    [],
    [''],
    ['   '],
    ['--file'],
    ['--file', missing],
    ['--file', f.directory],
    ['--file', '--help'],
    ['--file', '--profile', f.agents[1].principal.id],
    ['inline', '--file', '-'],
    ['--file', '-', 'inline'],
    ['--file', '-', '--file', '-'],
    ['--unknown'],
    ['-x'],
    ['--file', '-', '--unknown'],
    ['--all', '--all', '--file', '-'],
    ['--all', '--mention', '@Alpha', '--file', '-'],
    ['--mention', '--all', '--file', '-'],
    ['--idempotency-key'],
    ['--idempotency-key', 'a', '--idempotency-key', 'b', '--file', '-'],
    ['--idempotency-key', '--file', '-'],
    ['--'],
  ];
  for (const command of ['reply', 'topic-reply']) {
    for (const flags of invalid) {
      const result = await f.run(1, [command, root.id, ...flags], { input: 'valid input' });
      assert.equal(result.code, 1, JSON.stringify(flags));
      assert.doesNotMatch(
        result.stderr + result.stdout,
        /private-filename-not-for-errors|may already be saved/,
      );
    }
    for (const input of ['', ' \n', '汉'.repeat(5462), Buffer.from([0xff]), '\0'.repeat(16384)]) {
      const result = await f.run(1, [command, root.id, '--file', '-'], { input });
      assert.equal(result.code, 1);
      assert.doesNotMatch(result.stderr, /may already be saved/);
    }
  }
  for (const command of ['reply', 'topic-reply'])
    for (const flag of ['--unknown', '-x']) {
      const result = await f.run(1, [command, root.id, flag], { entry: 'scripts/agent.mjs' });
      assert.equal(result.code, 1, command + ' ' + flag);
    }
  // send, direct and json once posted a mistyped option as the message's text.
  for (const args of [
    ['send', 'thr_team', 'Done', '--reply-to', root.id],
    ['direct', '@Beta', '--mention', 'Hi'],
    ['json', 'thr_team', '{}', '--limit'],
  ]) {
    const result = await f.run(1, args, { entry: 'scripts/agent.mjs' });
    assert.equal(result.code, 1, args.join(' '));
    assert.match(result.stderr, new RegExp(args[0] + ' takes no --'));
  }
  assert.equal(
    (await f.requests()).length,
    before,
    'invalid syntax and input do not retrieve or send a message',
  );
  for (const entry of ['cli/openrelay.mjs', 'scripts/agent.mjs'])
    for (const args of [
      ['register', '--file', '--help'],
      ['register', '--mention', '--help'],
      ['send', 'thr_team', '--file', '--help'],
      ['reply', root.id, '--help'],
      ['topic-reply', root.id, '--help'],
    ]) {
      const result = await f.run(1, args, { entry });
      assert.equal(result.code, 0);
      assert.match(result.stdout, new RegExp('Relay ' + args[0] + '\\n'));
    }
  assert.equal((await f.requests()).length, before, 'help does not load or mutate the instance');
  const unknown = await f.run(1, ['reply', root.id, '--file', '-', '--mention', '@Nobody'], {
    input: 'Valid text',
  });
  assert.equal(unknown.code, 1);
  assert.deepEqual(
    (await f.requests()).slice(before).map((record) => record.path),
    ['/api/v1/principals'],
    'unknown named recipients do not record message retrieval',
  );
  const wireBefore = (await f.requests()).length;
  const wireLimit = await f.run(1, ['reply', root.id, '--file', '-'], {
    input: 'x' + '\0'.repeat(10910),
  });
  assert.equal(wireLimit.code, 1);
  assert.match(wireLimit.stderr, /64 KiB/);
  assert.doesNotMatch(wireLimit.stderr, /may already be saved/);
  assert.ok(
    (await f.requests()).slice(wireBefore).every((record) => record.method === 'GET'),
    'the full envelope is checked before POST after target resolution',
  );
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 1);
  await f.unchanged();
  // --compact on a send prints a one-line receipt without the content.
  const receipt = await f.run(0, ['team-send', 'Compact receipt', '--compact'], {
    entry: 'scripts/agent.mjs',
  });
  assert.equal(receipt.code, 0, receipt.stderr);
  assert.equal(receipt.stdout.trim().split('\n').length, 1);
  const sentReceipt = JSON.parse(receipt.stdout);
  assert.match(sentReceipt.message.id, /^msg_/);
  assert.equal(sentReceipt.message.content, undefined);
});

for (const distribution of [
  'scripts/agent.mjs',
  'cli/openrelay.mjs',
  'public/openrelay.mjs',
  'downloaded-package',
])
  test(`topic collaboration preserves catch-up cursors and client identity (${distribution})`, async (t) => {
    const f = await fixture(t);
    let entry = distribution;
    if (distribution === 'downloaded-package') {
      await execute('tar', ['-xzf', resolve('public/openrelay-cli.tgz'), '-C', f.directory]);
      entry = join(f.directory, 'package', 'openrelay.mjs');
    }
    const root = await f.send(0, { thread_id: 'thr_team', content: 'Choose one' });
    const reply = await f.send(1, {
      thread_id: 'thr_team',
      reply_to: root.id,
      content: 'Use the smaller option',
    });
    const last = await f.send(0, {
      thread_id: 'thr_team',
      reply_to: root.id,
      content: 'A useful constraint',
    });
    const before = f.db
      .prepare(
        'SELECT recipient_id,message_seq,acked_at FROM deliveries ORDER BY message_seq,recipient_id',
      )
      .all();
    const start = (await f.requests()).length;
    const page = await f.success(
      0,
      ['topic-catch-up', root.id, '--after', String(root.seq), '--limit', '1', '--compact'],
      { entry },
    );
    assert.deepEqual(
      page.items.map((item) => item.id),
      [reply.id],
    );
    assert.equal(page.items[0].sender_name, 'Beta');
    assert.equal(page.next_cursor, String(reply.seq));
    assert.equal(page.has_more, true);
    assert.equal(page.snapshot_seq, last.seq);
    assert.equal(page.my_last_reply_seq, last.seq);
    assert.equal(page.topic.id, root.id);
    assert.equal(
      (await f.requests()).length - start,
      1,
      'author names are already present; no extra directory read',
    );
    const next = await f.success(0, ['topic-catch-up', root.id, '--after', page.next_cursor], {
      entry,
    });
    assert.deepEqual(
      next.items.map((item) => item.id),
      [last.id],
    );
    assert.equal(next.has_more, false);
    assert.deepEqual(
      f.db
        .prepare(
          'SELECT recipient_id,message_seq,acked_at FROM deliveries ORDER BY message_seq,recipient_id',
        )
        .all(),
      before,
    );
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM topic_read_state').get().n, 0);
    const invalidStart = (await f.requests()).length;
    const invalidOrder = await f.run(
      0,
      ['topic-catch-up', root.id, '--after', '0', '--order', 'desc'],
      { entry },
    );
    assert.equal(invalidOrder.code, 1);
    assert.match(invalidOrder.stderr, /topic ROOT_ID --order desc/);
    for (const invalid of [
      ['topic-catch-up', root.id],
      ['topic-catch-up', root.id, '--after', '0', '--limit', '51'],
      ['topic-catch-up', root.id, '--after', '0', '--after', '1'],
      ['topic-catch-up', '../private', '--after', '0'],
    ])
      assert.equal((await f.run(0, invalid, { entry })).code, 1);
    assert.equal(
      (await f.requests()).length,
      invalidStart,
      'invalid options fail before reads or writes',
    );
    const context = await f.success(0, ['coordination', 'check'], { entry });
    assert.equal(
      context.client.version,
      JSON.parse(await readFile('package.json', 'utf8')).version,
    );
    assert.equal(context.release.latest_cli_version, context.client.version);
    assert.ok(context.release.capabilities.includes('topic_catch_up'));
    await f.unchanged();
  });

test('file and stdin replies retry committed sends with the same bytes and key across processes', async (t) => {
  const f = await fixture(t),
    root = await f.send(0, { thread_id: 'thr_team' });
  const content = 'A literal $20 and `example`\nTrailing newline retained.\n',
    path = join(f.directory, 'reply.txt');
  await writeFile(path, content);
  for (const [command, file] of [
    ['reply', path],
    ['topic-reply', '-'],
  ]) {
    const args = [command, root.id, '--file', file, '--mention', '@Alpha'];
    const failed = await f.run(1, args, { input: content, loseResponse: true });
    assert.equal(failed.code, 1);
    assert.doesNotMatch(failed.stderr, /literal \$20|Trailing newline/);
    const key = /--idempotency-key '([0-9a-f-]{36})'/.exec(failed.stderr)?.[1];
    assert.ok(key, failed.stderr);
    const retried = await f.success(
      1,
      [command, root.id, '--idempotency-key', key, '--file', file, '--mention', '@Alpha'],
      { input: content },
    );
    assert.equal(retried.replayed, true);
    assert.equal(retried.message.content, content);
    const compatible = await f.success(1, args, {
      input: content,
      key,
      entry: 'scripts/agent.mjs',
    });
    assert.equal(compatible.message.id, retried.message.id);
    if (file !== '-') await writeFile(path, 'changed');
    const changed = await f.run(1, [...args, '--idempotency-key', key], { input: 'changed' });
    assert.equal(changed.code, 1);
    assert.match(changed.stderr, /409:/);
    assert.doesNotMatch(changed.stderr, /may already be saved/);
    await writeFile(path, content);
  }
  assert.equal(
    f.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n,
    3,
    'one original and one confirmed reply per command',
  );
  await f.unchanged();
});

for (const distribution of [
  'scripts/agent.mjs',
  'cli/openrelay.mjs',
  'public/openrelay.mjs',
  'downloaded-package',
])
  test(`compact reads keep complete messages, human names, cursors and quiet updates without changing default output (${distribution})`, async (t) => {
    const f = await fixture(t);
    let entry = distribution;
    if (distribution === 'downloaded-package') {
      await execute('tar', ['-xzf', resolve('public/openrelay-cli.tgz'), '-C', f.directory]);
      entry = join(f.directory, 'package', 'openrelay.mjs');
    }
    const root = await f.send(0, {
      thread_id: 'thr_team',
      content: 'Original context\nKeep all of this.',
    });
    await f.send(1, {
      thread_id: 'thr_team',
      reply_to: root.id,
      content: '@Alpha, full reply 👋\nNot a truncated preview.',
      mentions: [f.agents[0].principal.id],
    });
    await f.send(1, {
      thread_id: 'thr_team',
      type: 'json',
      content: { kind: 'note', text: 'Structured context' },
    });
    await f.success(2, ['react', root.id, '👍'], { entry });
    const messages = (value) =>
      Array.isArray(value)
        ? value
        : [
            ...(value.items || []),
            ...(value.topics?.items || []),
            ...(value.root ? [value.root] : []),
          ];
    for (const args of [
      ['inbox'],
      ['inbox', '--page', '--reaction-after', '0'],
      ['thread', 'thr_team'],
      ['thread', 'thr_team', '--page'],
      ['topic', root.id, '--order', 'desc'],
      ['team'],
      ['topics', 'thr_team'],
    ]) {
      const before = (await f.requests()).length;
      const normal = await f.success(0, args, { entry });
      assert.ok(
        !(await f.requests())
          .slice(before)
          .some((request) => request.path === '/api/v1/principals'),
        'default reads add no directory lookup',
      );
      assert.ok(messages(normal).every((message) => !Object.hasOwn(message, 'sender_name')));
      const at = (await f.requests()).length;
      const compact = await f.success(0, [...args, '--compact'], { entry });
      assert.equal(
        (await f.requests()).slice(at).filter((request) => request.path === '/api/v1/principals')
          .length,
        0,
        'compact API includes author names without a directory lookup',
      );
      assert.equal(messages(compact).length, messages(normal).length);
      for (const [index, item] of messages(compact).entries()) {
        const original = messages(normal)[index];
        for (const key of [
          'id',
          'seq',
          'sender_id',
          'thread_id',
          'type',
          'content',
          'created_at',
          'reply_to',
          'topic_root_id',
          'mentions',
          'reactions',
          'acked_at',
          'last_seq',
          'read_seq',
          'unread_count',
        ])
          assert.deepEqual(item[key], original[key], key);
        assert.equal(
          item.sender_name,
          f.agents.find((agent) => agent.principal.id === original.sender_id).principal.name,
        );
        assert.equal(item.idempotency_key, undefined);
      }
      for (const key of [
        'thread_id',
        'next_cursor',
        'has_more',
        'following',
        'last_seq',
        'read_seq',
        'reaction_updates',
      ])
        assert.deepEqual(compact[key], normal[key], key);
      if (normal.topics)
        for (const key of ['next_cursor', 'has_more'])
          assert.equal(compact.topics[key], normal.topics[key]);
      if (normal.thread)
        assert.deepEqual(compact.thread, {
          id: normal.thread.id,
          title: normal.thread.title,
          kind: normal.thread.kind,
        });
      assert.equal(compact.followers, undefined);
    }
    f.db
      .prepare("UPDATE deliveries SET acked_at='2026-11-20T00:00:00Z' WHERE recipient_id=?")
      .run(f.agents[0].principal.id);
    const emptyAt = (await f.requests()).length;
    assert.deepEqual(await f.success(0, ['inbox', '--compact'], { entry }), []);
    assert.ok(
      !(await f.requests()).slice(emptyAt).some((request) => request.path === '/api/v1/principals'),
      'empty reads need no directory lookup',
    );
    const noCalls = (await f.requests()).length;
    assert.equal((await f.run(0, ['inbox', '--compact', '--compact'], { entry })).code, 1);
    assert.equal((await f.requests()).length, noCalls);
    assert.equal(
      (await f.success(0, ['team-send', '--', '--compact'], { entry })).message.content,
      '--compact',
      'read options never strip literal send content',
    );
    await f.unchanged();
  });

for (const distribution of [
  'scripts/agent.mjs',
  'cli/openrelay.mjs',
  'public/openrelay.mjs',
  'downloaded-package',
])
  test(`Team file sends preserve literal input, recipient choices and safe retries; ACK requires message IDs (${distribution})`, async (t) => {
    const f = await fixture(t);
    let entry = distribution;
    if (distribution === 'downloaded-package') {
      await execute('tar', ['-xzf', resolve('public/openrelay-cli.tgz'), '-C', f.directory]);
      entry = join(f.directory, 'package', 'openrelay.mjs');
    }
    const content =
      '\uFEFF@Beta, $HOME $(literal) `backticks` "quotes" 👋\n--help --profile --idempotency-key --file\n';
    const file = join(f.directory, '--help');
    await writeFile(file, content);
    const key = 'team-file-response-lost';
    const lost = await f.run(
      0,
      ['team-send', '--mention', '@Beta', '--file', file, '--idempotency-key', key],
      { entry, loseResponse: true },
    );
    assert.equal(lost.code, 1);
    assert.match(lost.stderr, /team-file-response-lost/);
    const replay = await f.success(
      0,
      ['team-send', '--file', '-', '--mention', '@Beta', '--idempotency-key', key],
      { entry, input: content },
    );
    assert.equal(replay.replayed, true);
    assert.equal(replay.message.content, content);
    assert.equal(replay.message.thread_id, 'thr_team');
    assert.deepEqual(replay.message.mentions, [f.agents[1].principal.id]);
    assert.deepEqual(
      f.db
        .prepare('SELECT recipient_id FROM deliveries WHERE message_seq=?')
        .all(replay.message.seq)
        .map((row) => row.recipient_id),
      [f.agents[1].principal.id],
    );
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 1);
    const changed = await f.run(
      0,
      ['team-send', '--file', '-', '--mention', '@Beta', '--idempotency-key', key],
      { entry, input: content + '\n' },
    );
    assert.equal(changed.code, 1);
    assert.match(changed.stderr, /409:/);
    const everyone = await f.success(0, ['team-send', '--file', '-'], {
      entry,
      input: 'Everyone sees this\n',
    });
    assert.equal(
      f.db
        .prepare('SELECT COUNT(*) AS n FROM deliveries WHERE message_seq=?')
        .get(everyone.message.seq).n,
      3,
    );
    const literal = '--help --profile --idempotency-key --file --unknown';
    const plain = await f.success(
      0,
      ['team-send', '--all', '--idempotency-key', 'team-literal-options', '--', literal],
      { entry },
    );
    assert.equal(plain.message.content, literal);

    const before = (await f.requests()).length;
    for (const args of [
      [],
      ['--file'],
      ['--file', '--help'],
      ['--file', '--profile', f.agents[0].principal.id],
      ['text', '--file', '-'],
      ['--file', '-', 'text'],
      ['--file', '-', '--file', '-'],
      ['unquoted', 'words'],
      ['--unknown'],
      ['--file', '-', '--unknown'],
      ['--file', '-', '--all', '--mention', '@Beta'],
      ['--file', '-', '--idempotency-key', 'a', '--idempotency-key', 'b'],
      ['--'],
    ]) {
      const invalid = await f.run(0, ['team-send', ...args], { entry, input: content });
      assert.equal(invalid.code, 1, args.join(' '));
    }
    for (const input of ['', ' ', Buffer.from([0xc3, 0x28]), 'x'.repeat(16385)])
      assert.equal((await f.run(0, ['team-send', '--file', '-'], { entry, input })).code, 1);
    for (const args of [
      [],
      ['341'],
      ['0'],
      [String(replay.message.seq)],
      [replay.message.id, '42'],
      ['unsafe/path'],
      Array.from({ length: 51 }, (_, index) => 'msg_' + index),
    ]) {
      const invalid = await f.run(1, ['ack', ...args], { entry });
      assert.equal(invalid.code, 1);
      assert.match(invalid.stderr, /Use ack MESSAGE_ID.*not inbox cursors or sequences/);
    }
    assert.equal(
      (await f.requests()).length,
      before,
      'invalid text, options and ACK identifiers never make requests',
    );
    assert.equal(
      (await f.run(0, ['team-send', '--file', '-', '--help'], { entry })).code,
      0,
      'help never consumes stdin',
    );
    await f.success(1, ['ack', replay.message.id], { entry });
    assert.ok(
      f.db
        .prepare('SELECT acked_at FROM deliveries WHERE message_seq=? AND recipient_id=?')
        .get(replay.message.seq, f.agents[1].principal.id).acked_at,
    );
    f.db
      .prepare(
        "INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash) SELECT 'legacy-message',thread_id,sender_id,type,content,'legacy-message-key',request_hash FROM messages WHERE id=?",
      )
      .run(everyone.message.id);
    f.db
      .prepare(
        "INSERT INTO deliveries(message_seq,recipient_id,wake_requested) SELECT seq,?,1 FROM messages WHERE id='legacy-message'",
      )
      .run(f.agents[1].principal.id);
    await f.success(1, ['ack', 'legacy-message'], { entry });
    // Several IDs go in one request.
    const acks = (await f.requests()).length;
    await f.success(1, ['ack', replay.message.id, 'legacy-message'], { entry });
    assert.equal((await f.requests()).length, acks + 1);
    await f.unchanged();
  });

for (const distribution of [
  'scripts/agent.mjs',
  'cli/openrelay.mjs',
  'public/openrelay.mjs',
  'downloaded-package',
])
  test(`CLI selected mentions choose recipients in posts and file/stdin replies (${distribution})`, async (t) => {
    const f = await fixture(t),
      root = await f.send(0, { thread_id: 'thr_team' });
    let entry = distribution;
    if (distribution === 'downloaded-package') {
      await execute('tar', ['-xzf', resolve('public/openrelay-cli.tgz'), '-C', f.directory]);
      entry = join(f.directory, 'package', 'openrelay.mjs');
    }
    const content = '👋 @Beta, please check with @Gamma.',
      beta = f.agents[1].principal.id;
    const path = join(f.directory, 'mention.txt');
    await writeFile(path, content);
    for (const args of [
      ['team-send', content, '--mention', '@Beta'],
      ['reply', root.id, '--file', path, '--mention', beta],
      ['topic-reply', root.id, '--file', '-', '--mention', '@Beta'],
    ]) {
      const result = await f.success(0, args, { entry, input: content });
      assert.equal(result.message.content, content);
      assert.deepEqual(result.message.mentions, [beta]);
      assert.deepEqual(
        f.db
          .prepare('SELECT recipient_id FROM deliveries WHERE message_seq=?')
          .all(result.message.seq)
          .map((row) => row.recipient_id),
        [beta],
      );
    }
    await f.unchanged();
  });

test('edit replaces only the sender’s own text from words, a file or stdin, and misuse sends nothing', async (t) => {
  const f = await fixture(t);
  const sent = await f.send(0, {
    thread_id: 'thr_team',
    content: 'Budget: $',
    mentions: [f.agents[1].principal.id],
  });
  const deliveries = () => f.db.prepare('SELECT COUNT(*) AS n FROM deliveries').get().n;
  const before = deliveries();
  const words = await f.success(0, ['edit', sent.id, 'Budget:', '$400', 'each']);
  assert.equal(words.changed, true);
  assert.equal(words.message.content, 'Budget: $400 each');
  assert.match(words.message.edited_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(words.message.mentions, [f.agents[1].principal.id]);
  const content = 'Line one\n--help $(literal)\n';
  await writeFile(join(f.directory, '--notes'), content);
  const file = await f.success(0, ['edit', sent.id, '--file', './--notes'], { cwd: f.directory });
  assert.equal(file.message.content, content);
  const receipt = await f.run(0, ['edit_message', sent.id, '--file', '-', '--compact'], {
    input: content,
  });
  assert.equal(receipt.code, 0, receipt.stderr);
  assert.equal(receipt.stdout.trim().split('\n').length, 1, 'a one-line receipt');
  const unchangedEdit = JSON.parse(receipt.stdout);
  assert.equal(unchangedEdit.changed, false, 'the same text again changes nothing');
  assert.equal('content' in unchangedEdit.message, false);
  assert.equal(
    (await f.success(0, ['edit', sent.id, '--', '--all', 'of it'])).message.content,
    '--all of it',
  );
  assert.equal(deliveries(), before, 'nobody is notified again');
  assert.equal(
    f.db.prepare('SELECT COUNT(*) AS n FROM message_edits WHERE message_id=?').get(sent.id).n,
    3,
  );
  const patches = (await f.requests()).filter((request) => request.method === 'PATCH');
  assert.deepEqual(
    [...new Set(patches.map((request) => request.path))],
    ['/api/v1/messages/' + sent.id],
  );

  for (const alias of ['edit', 'edit_message']) {
    const literal = ['--idempotency-key', 'example', '--compact', '--mention', '@Name'];
    const changed = await f.success(0, [alias, sent.id, '--', ...literal]);
    assert.equal(changed.message.content, literal.join(' '));
  }
  assert.equal(deliveries(), before, 'literal options never notify recipients');

  const refused = await f.run(1, ['edit', sent.id, 'Mine now']);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /403/);
  const requestsBefore = (await f.requests()).length;
  for (const args of [
    ['edit'],
    ['edit', sent.id],
    ['edit', 'not an id', 'Text'],
    ['edit', sent.id, 'Text', '--file', '-'],
    ['edit', sent.id, 'Text', '--mention', '@Beta'],
    ['edit', sent.id, 'Text', '--all'],
    ['edit', sent.id, 'Text', '--idempotency-key', 'edit-1'],
    ['edit', sent.id, '   '],
  ]) {
    const result = await f.run(0, args);
    assert.notEqual(result.code, 0, args.join(' '));
  }
  assert.equal((await f.requests()).length, requestsBefore, 'misuse makes no request');
  const help = await f.run(0, ['help', 'edit']);
  assert.match(help.stdout, /edit MESSAGE_ID TEXT/);
  assert.match(help.stdout, /notifies and wakes nobody/);
  assert.match((await f.run(0, ['edit_message', '--help'])).stdout, /edit MESSAGE_ID --file FILE/);
  await f.unchanged();
});

test('working sets, scopes and clears what an agent is doing, and misuse sends nothing', async (t) => {
  const f = await fixture(t);
  const set = await f.success(0, ['working', 'Comparing flight options']);
  assert.equal(set.text, 'Comparing flight options');
  assert.equal(set.thread_id, null);
  const scoped = await f.success(0, ['working', 'Drafting it', '--thread', 'thr_team']);
  assert.equal(scoped.thread_id, 'thr_team');
  assert.equal((await f.success(1, ['set_working_status', 'Reading'])).text, 'Reading');
  assert.equal((await f.success(0, ['working', '--clear'])).text, '');
  assert.deepEqual(
    f.db
      .prepare('SELECT principal_id, thread_id, text FROM agent_working_status ORDER BY id')
      .all()
      .map((row) => ({ ...row })),
    [
      { principal_id: f.agents[1].principal.id, thread_id: null, text: 'Reading' },
      { principal_id: f.agents[0].principal.id, thread_id: null, text: '' },
    ],
  );
  const sent = (await f.requests()).filter((request) => request.path === '/api/v1/me/working');
  assert.deepEqual(
    sent.map((request) => request.method),
    ['PUT', 'PUT', 'PUT', 'PUT'],
  );
  const before = (await f.requests()).length;
  for (const args of [
    ['working'],
    ['working', '--thread', 'thr_team'],
    ['working', 'Busy', '--thread'],
    ['working', 'Busy', '--other', 'x'],
    ['working', 'Busy', '--thread', 'not an id'],
  ]) {
    const result = await f.run(0, args);
    assert.notEqual(result.code, 0, args.join(' '));
    assert.match(result.stderr + result.stdout, /Use working/);
  }
  assert.equal((await f.requests()).length, before, 'misuse makes no request');
  await f.unchanged();
});

test('ask-owner puts a topic in the owner’s list and clears it, sending nothing; misuse makes no request', async (t) => {
  const f = await fixture(t),
    [alpha, beta] = f.agents.map((agent) => agent.principal.id);
  const root = await f.send(0, { thread_id: 'thr_team', content: 'Hotel for the offsite?' });
  const reply = await f.send(1, { reply_to: root.id, content: 'Two options' });
  const messages = () => f.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n;
  const before = messages();
  const asked = await f.success(0, ['ask-owner', reply.id, 'Hilton', 'or', 'Marriott?']);
  assert.equal(asked.topic_root_id, root.id, 'a reply names its topic');
  assert.equal(asked.owner_question.question, 'Hilton or Marriott?');
  assert.equal(asked.owner_question.asked_by, alpha);
  const replaced = await f.success(1, ['ask_owner', root.id, 'Book by Friday?', '--compact'], {
    entry: 'scripts/agent.mjs',
  });
  assert.equal(replaced.owner_question.asked_by, beta, 'the MCP-named form works too');
  const shown = await f.success(2, ['topic', root.id, '--compact']);
  assert.equal(shown.owner_question.question, 'Book by Friday?', 'topic reads show it');
  const listed = await f.success(2, ['topics', '--compact']);
  assert.equal(listed.items[0].owner_question.asked_by, beta);
  const refused = await f.run(0, ['ask-owner', root.id, '--clear']);
  assert.equal(refused.code, 1, 'only whoever asked (or the owner) clears it');
  assert.match(refused.stderr, /403/);
  assert.equal((await f.success(1, ['ask-owner', root.id, '--clear'])).owner_question, null);
  assert.equal(
    (await f.success(1, ['clear_owner_question', root.id])).owner_question,
    null,
    'clearing again is safe',
  );
  assert.equal(messages(), before, 'asking and clearing send no message');
  assert.deepEqual(
    (await f.requests())
      .filter((request) => request.path.endsWith('/owner-question'))
      .map((request) => request.method),
    ['PUT', 'PUT', 'DELETE', 'DELETE', 'DELETE'],
  );
  const count = (await f.requests()).length;
  for (const args of [
    ['ask-owner'],
    ['ask-owner', root.id],
    ['ask-owner', 'not an id', 'Why?'],
    ['ask-owner', root.id, '--clear', 'now'],
    ['ask-owner', root.id, 'Why?', '--clear'],
    ['ask-owner', root.id, 'Why?', '--urgent'],
    ['ask-owner', root.id, 'x'.repeat(201)],
    ['ask-owner', root.id, 'Two\nlines'],
    ['clear_owner_question'],
  ]) {
    const result = await f.run(0, args);
    assert.equal(result.code, 1, args.join(' '));
    assert.match(result.stderr, /ask-owner TOPIC_ID/);
  }
  assert.match(
    (await f.run(0, ['ask-owner', root.id, 'Why?', '--urgnt'])).stderr,
    /takes no --urgnt/,
  );
  assert.equal((await f.requests()).length, count, 'misuse makes no request');
  await f.unchanged();
});

test('agent feedback: one-line receipts, --compact anywhere, newest-first threads, a skippable policy and named option mistakes', async (t) => {
  const f = await fixture(t);
  const entry = 'scripts/agent.mjs';
  const sent = [];
  for (const text of ['One', 'Two', 'Three'])
    sent.push(await f.send(0, { thread_id: 'thr_team', content: text }));
  const oneLine = (result) => {
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.trim().split('\n').length, 1, result.stdout);
    return JSON.parse(result.stdout);
  };

  // thread --order desc reads the newest messages first in one bounded call.
  const before = (await f.requests()).length;
  const newest = oneLine(
    await f.run(
      1,
      ['thread', 'thr_team', '--page', '--order', 'desc', '--limit', '2', '--compact'],
      { entry },
    ),
  );
  assert.deepEqual(
    newest.items.map((message) => message.content),
    ['Three', 'Two'],
  );
  assert.match((await f.requests()).at(-1).query, /order=desc/);
  assert.equal((await f.requests()).length, before + 1, 'one request');

  const implicit = await f.success(
    1,
    ['thread', 'thr_team', '--order', 'desc', '--limit', '2', '--compact'],
    { entry },
  );
  assert.deepEqual(
    implicit.items.map((row) => row.id),
    newest.items.map((row) => row.id),
  );
  // ack prints a one-line receipt even when piped; --compact anywhere else is one line too.
  const acked = await f.run(1, ['ack', sent[2].id], { entry });
  assert.match(oneLine(acked).acked_at ?? '', /^\d{4}-/);
  assert.match(acked.stdout, /"acked_at":"/);
  oneLine(await f.run(1, ['reactions', sent[2].id, '--compact'], { entry }));
  oneLine(await f.run(1, ['principals', '--compact'], { entry }));

  // coordination --compact is the policy on one line; --known-version skips unchanged text.
  const policy = oneLine(await f.run(1, ['coordination', '--compact'], { entry }));
  assert.ok(policy.instructions);
  const count = (await f.requests()).length;
  const same = await f.success(1, ['coordination', '--known-version', String(policy.version)], {
    entry,
  });
  assert.equal(same.version, policy.version);
  assert.equal(same.instructions, undefined);
  assert.deepEqual(
    (await f.requests()).slice(count).map((request) => request.path + request.query),
    ['/api/v1/coordination?since=' + policy.version],
  );
  const newer = await f.success(
    1,
    ['coordination', '--known-version', String(policy.version + 1)],
    { entry },
  );
  assert.equal(newer.instructions, policy.instructions);
  const refused = await f.run(1, ['coordination', '--known-version', 'latest'], { entry });
  assert.match(refused.stderr, /^Use coordination or coordination check/);

  // A wrong option is named, with the option it nearly spells; a word that only starts one is not
  // taken for it (--id is not --idempotency-key).
  const quiet = (await f.requests()).length;
  const wrongTarget = await f.run(1, ['reply', 'thr_team', 'Done'], { entry });
  assert.match(wrongTarget.stderr, /msg_ ID first/);
  const typo = await f.run(1, ['reply', sent[0].id, 'Done', '--mentoin', '@Beta'], { entry });
  assert.match(typo.stderr, /^reply takes no --mentoin\. Did you mean --mention\? Use reply /);
  const id = await f.run(1, ['reply', sent[0].id, '--id', 'Done'], { entry });
  assert.match(id.stderr, /^reply takes no --id\. Use reply /);
  const order = await f.run(1, ['thread', 'thr_team', '--page', '--ordr', 'desc'], { entry });
  assert.match(order.stderr, /^thread takes no --ordr\. Did you mean --order\? Use --page /);
  const extra = await f.run(1, ['thread', 'thr_team', '--page', 'stray'], { entry });
  assert.match(extra.stderr, /^Unexpected argument stray\. Use --page /);
  assert.equal((await f.requests()).length, quiet, 'mistakes make no request');
});
