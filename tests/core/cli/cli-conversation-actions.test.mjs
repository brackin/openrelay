import { seedProjectChannel } from '../../helpers/project-channel.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expectCompactMessages } from '../../helpers/http.mjs';
import { cliApi as fixture, distributions } from '../../helpers/cli-api.mjs';

const ids = (items) => items.map((item) => item.id);

test('invalid send keys fail locally from the environment or before a reply lookup', async (t) => {
  const f = await fixture(t);
  for (const result of [
    await f.run(0, ['send', 'thr_team', 'Hi', '--compact'], { key: 'private🙂' }),
    await f.run(0, ['reply', 'msg_fixture', 'Hi', '--compact', '--idempotency-key', 'private🙂']),
  ]) {
    assert.equal(result.code, 1);
    assert.doesNotMatch(result.stderr, /private|delivery_uncertain/);
    assert.match(JSON.parse(result.stderr).error.message, /--idempotency-key.*HTTP header/);
  }
  assert.deepEqual(await f.requests(), []);
});

for (const distribution of distributions)
  test(`send-message sends a typed group artifact, replays it and replies in one request (${distribution})`, async (t) => {
    const f = await fixture(t, { distribution });
    const [a, b, c] = f.agents.map(({ principal }) => principal.id);
    const body = {
      to: [b, c],
      type: 'artifact',
      content: {
        url: 'https://files.example.test/report',
        title: 'Report',
        caption: 'x'.repeat(33000),
      },
    };
    const input = JSON.stringify(body);
    const retry = ['--idempotency-key', 'artifact-key'];
    await writeFile(join(f.directory, '--compact'), input);
    const first = await f.success(0, ['send-message', './--compact', ...retry], {
      cwd: f.directory,
    });
    assert.equal(first.replayed, false);
    assert.equal(first.message.type, 'artifact');
    assert.deepEqual(first.message.content, body.content);
    const again = await f.success(0, ['send-message', ...retry, '-', '--compact'], { input });
    assert.equal(again.replayed, true);
    assert.equal(again.message.id, first.message.id);
    assert.equal('content' in again.message, false);
    const reply = {
      reply_to: first.message.id,
      type: 'url',
      content: 'https://files.example.test/review',
      notify: 'reply',
      expected_recipients: [a, c],
    };
    const result = await f.success(1, ['send-message', '-'], { input: JSON.stringify(reply) });
    assert.equal(result.message.reply_to, first.message.id);
    assert.equal(result.message.thread_id, first.message.thread_id);
    const calls = await f.requests();
    assert.deepEqual(
      calls.map(({ body }) => body),
      [body, body, reply],
    );
    assert.ok(calls.every(({ method, path }) => method === 'POST' && path === '/api/v1/messages'));
    assert.equal(calls[0].key, 'artifact-key');
    assert.equal(calls[1].key, 'artifact-key');
    const changed = await f.run(0, ['send-message', '-', ...retry], {
      input: JSON.stringify({ ...body, to: [b] }),
    });
    assert.equal(changed.code, 1);
    assert.match(changed.stderr, /409/);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 2);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM message_reads').get().n, 0);
  });

test('batch receipts preserve order, while only message reads a body and neither ACKs', async (t) => {
  const f = await fixture(t);
  const recipient = f.agents[1].principal.id;
  const first = await f.send(0, { to: [recipient], content: 'A private note' });
  const second = await f.send(0, { thread_id: first.thread_id });
  const args = [
    'receipts',
    '--thread',
    first.thread_id,
    second.id,
    first.id,
    second.id,
    '--compact',
  ];
  const batch = await f.success(1, args);
  assert.equal((await f.requests()).length, 1);
  assert.deepEqual(
    batch.items.map((row) => row.message_id),
    [second.id, first.id],
  );
  assert.deepEqual(batch.items[1], await f.success(1, ['receipts', first.id]));
  assert.ok(batch.items.every((row) => !row.readers.length && !('content' in row)));
  const other = await f.send(0, { thread_id: 'thr_team' });
  for (const [who, invalid] of [
    [2, args],
    [2, ['message', first.id]],
    [1, [...args, other.id]],
  ]) {
    const denied = await f.run(who, invalid);
    assert.equal(denied.code, 1);
    assert.equal(denied.stdout, '');
    assert.match(denied.stderr, /404/);
  }
  const read = await f.success(1, ['message', first.id]);
  assert.equal(read.message.content, first.content);
  const after = await f.success(0, args);
  assert.deepEqual(after.items[0], batch.items[0]);
  assert.ok(after.items[1].recipients[0].read_at);
  assert.equal(after.items[1].recipients[0].acked_at, null);
});

test('chats keeps existing views and pages recent brief conversations without message bodies', async (t) => {
  const f = await fixture(t);
  seedProjectChannel(f.db);
  await f.send(0, { thread_id: 'thr_channel_projects' });
  await f.send(0, { thread_id: 'thr_team', content: 'Latest body' });
  const chats = await f.success(1, ['chats', '--compact']);
  assert.equal(chats[0].last_message.content, 'Latest body');
  assert.equal(
    (await f.success(1, ['chats', '--page', '--sort', 'created', '--order', 'desc'])).items[0].id,
    'thr_channel_projects',
  );
  const args = [
    'chats',
    '--brief',
    '--page',
    '--order',
    'desc',
    '--sort',
    'activity',
    '--limit',
    '1',
  ];
  const first = await f.success(1, args);
  assert.equal(first.items[0].id, 'thr_team');
  assert.equal(first.items[0].message_count, 1);
  assert.equal('last_message' in first.items[0], false);
  assert.ok(first.items[0].members.some((member) => member.id === f.agents[1].principal.id));
  assert.match(first.next_cursor, /^activity:/);
  const second = await f.success(1, [...args, '--after', first.next_cursor, '--compact']);
  assert.deepEqual(ids(second.items), ['thr_channel_projects']);
  assert.deepEqual(await f.success(1, ['chats', '--brief']), [...first.items, ...second.items]);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM message_reads').get().n, 0);
});

test('topic-reply accepts roots or nested reply IDs, preserves recipients and leaves legacy reply targets unchanged', async (t) => {
  const f = await fixture(t);
  seedProjectChannel(f.db);
  for (const destination of [
    { thread_id: 'thr_team' },
    { thread_id: 'thr_channel_projects' },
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
  assert.deepEqual(ids(newest.items), ids(replies.slice(3)).reverse());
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
  assert.deepEqual(ids(older.items), ids(replies.slice(0, 3)).reverse());
  assert.equal(older.has_more, false);
  assert.equal(older.next_cursor, String(replies[0].seq));
  const compatible = await f.success(1, ['topic', root.id], { entry: 'scripts/agent.mjs' });
  assert.deepEqual(ids(compatible.items), ids(replies.slice(0, 20)));
  const second = await f.send(0, { thread_id: root.thread_id, content: 'Another root' });
  assert.deepEqual(ids((await f.success(1, ['team'])).topics.items), [second.id, root.id]);
  assert.deepEqual(ids((await f.success(1, ['topics'])).items), [second.id, root.id]);
  assert.deepEqual(ids((await f.success(1, ['topics', root.thread_id, '--order', 'asc'])).items), [
    root.id,
    second.id,
  ]);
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
});

test('topic limits preserve paging and invalid commands fail briefly without requests', async (t) => {
  const f = await fixture(t);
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
  const team = await f.success(1, ['team', '--limit', '2']);
  assert.deepEqual(ids(team.topics.items), ids(roots.slice(-2)).reverse());
  assert.equal(team.topics.has_more, true);
  const earlier = await f.success(1, [
    'team',
    '--page',
    '--after',
    team.topics.next_cursor,
    '--limit',
    '2',
  ]);
  assert.deepEqual(ids(earlier.topics.items), ids(roots.slice(1, 3)).reverse());
  const topics = await f.success(1, ['topics', 'thr_team', '--limit', '1', '--order', 'asc']);
  assert.deepEqual(ids(topics.items), [roots[0].id]);
  assert.equal(topics.next_cursor, String(roots[0].seq));
  assert.equal(topics.has_more, true);
  const newest = await f.success(1, ['topic', roots[0].id, '--limit', '2', '--order', 'desc']);
  assert.deepEqual(ids(newest.items), ids(replies.slice(-2)).reverse());
  assert.equal(newest.root.id, roots[0].id);
  assert.equal(newest.has_more, true);
  const older = await f.success(1, [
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
  ]);
  assert.deepEqual(ids(older.items), ids(replies.slice(1, 3)).reverse());
  assert.equal(older.next_cursor, String(replies[1].seq));
  assert.equal(older.has_more, true);
  const all = await f.success(1, ['topic', roots[0].id, '--limit', '100']);
  assert.deepEqual(ids(all.items), ids(replies));
  assert.equal(all.has_more, false);

  const before = (await f.requests()).length;
  const result = await f.run(1, ['topic', roots[0].id, '--limit', '101']);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Limit must be/);
  const unknown = await f.run(1, ['not-a-openrelay-command']);
  assert.equal(unknown.code, 1);
  assert.equal(unknown.stdout, '');
  assert.match(
    unknown.stderr,
    /^Unknown command: not-a-openrelay-command\. Run openrelay help to list commands\.$/m,
  );
  assert.doesNotMatch(unknown.stderr, /Commands:|join --invite|OpenRelay CLI|Relay CLI/);
  for (const name of ['constructor', '__proto__']) {
    const invalid = await f.run(1, [name]);
    assert.equal(invalid.code, 1);
    assert.ok(invalid.stderr.startsWith('Unknown command: ' + name + '.'));
  }
  const typo = await f.run(1, ['inbxo']);
  assert.match(typo.stderr, /Unknown command: inbxo\. Did you mean inbox\?/);
  const version = await f.run(1, ['--version']);
  assert.equal(version.code, 0);
  assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+/);
  assert.equal(
    (await f.requests()).length,
    before,
    'invalid limits and unknown commands do not fetch or mutate anything',
  );
});

test('invalid topic limits and repeated page options fail before making requests', async (t) => {
  const f = await fixture(t);
  const root = await f.send(0, { thread_id: 'thr_team' });
  for (const flags of [
    ['--limit'],
    ...['0', '-1', '1.5', 'Infinity', 'nope'].map((value) => ['--limit', value]),
  ]) {
    const result = await f.run(1, ['topic', root.id, ...flags]);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Limit must be/);
  }
  for (const args of [['team'], ['topics', 'thr_team'], ['topic', root.id]]) {
    const result = await f.run(1, [...args, '--limit', '2', '--limit', '3']);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /use each option once/);
  }
  assert.deepEqual(await f.requests(), []);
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
});

test('legacy sends reject duplicate retry keys clearly before sending', async (t) => {
  const f = await fixture(t);
  for (const args of [
    ['send', 'thr_team', 'Hello'],
    ['direct', f.agents[1].principal.id, 'Hello'],
    ['json', 'thr_team', '{"message":"Hello"}'],
    ['send-file', 'thr_team', '-'],
    ['json-file', 'thr_team', '-'],
  ]) {
    const result = await f.run(0, [
      ...args,
      '--idempotency-key',
      'first',
      '--idempotency-key',
      'second',
    ]);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Use --idempotency-key KEY once\./);
    assert.doesNotMatch(result.stderr, /is not defined|may already be saved/);
  }
  assert.deepEqual(await f.requests(), [], 'ambiguous retry keys never make a request');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 0);
});

test('file and stdin replies preserve literal text, target and recipients across Team, Projects and DMs', async (t) => {
  const f = await fixture(t);
  seedProjectChannel(f.db);
  const content =
    '\uFEFFHello 世界\n$HOME $(literal) `backticks` "quotes" \\ path\n--help --profile --idempotency-key --file\n';
  await writeFile(join(f.directory, '--help'), content);
  for (const destination of [
    { thread_id: 'thr_team' },
    { thread_id: 'thr_channel_projects' },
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
});

test('reply recipient overrides and literal-option bodies', async (t) => {
  const f = await fixture(t),
    root = await f.send(0, { thread_id: 'thr_team', mentions: [f.agents[1].principal.id] });
  for (const command of ['reply', 'topic-reply']) {
    const all = await f.success(1, [command, root.id, '--all', '--file', '-'], {
      input: 'Everyone gets this\n',
    });
    assert.equal(
      f.db.prepare('SELECT COUNT(*) AS n FROM deliveries WHERE message_seq=?').get(all.message.seq)
        .n,
      3,
    );
    const selected = await f.success(
      1,
      [command, root.id, '--file', '-', '--mention', '@Alpha', '--mention', '@Gamma'],
      { input: 'Only the selected recipients\n' },
    );
    assert.deepEqual(
      selected.message.mentions,
      [f.agents[0].principal.id, f.agents[2].principal.id].sort(),
    );
    const words = [
      '--help',
      '--profile',
      '--idempotency-key',
      '--file',
      '--ack-input',
      '--unknown',
      '-x',
    ];
    const literal = await f.success(1, [
      command,
      root.id,
      '--idempotency-key',
      crypto.randomUUID(),
      '--',
      ...(command === 'reply' ? words : [words.join(' ')]),
    ]);
    assert.equal(literal.message.content, words.join(' '));
    const inline = await f.success(1, [
      command,
      root.id,
      ...(command === 'reply' ? ['Legacy', 'unquoted', 'text'] : ['Legacy quoted text']),
      '--mention',
      '@Alpha',
    ]);
    assert.equal(
      inline.message.content,
      command === 'reply' ? 'Legacy unquoted text' : 'Legacy quoted text',
    );
    assert.deepEqual(inline.message.mentions, [f.agents[0].principal.id]);
    for (const content of ['- A Markdown bullet\n- another', '-5', '-2.5', '-']) {
      const compatible = await f.success(1, [command, root.id, content]);
      assert.equal(compatible.message.content, content, command);
    }
  }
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
  // Both aliases call sendText. Exercise every invalid input once, then
  // verify that each entry point rejects an unknown option before a read.
  for (const flags of invalid) {
    const result = await f.run(1, ['reply', root.id, ...flags], { input: 'valid input' });
    assert.equal(result.code, 1, JSON.stringify(flags));
    assert.doesNotMatch(
      result.stderr + result.stdout,
      /private-filename-not-for-errors|may already be saved/,
    );
  }
  for (const input of ['', ' \n', '汉'.repeat(5462), Buffer.from([0xff]), '\0'.repeat(16384)]) {
    const result = await f.run(1, ['topic-reply', root.id, '--file', '-'], { input });
    assert.equal(result.code, 1);
    assert.doesNotMatch(result.stderr, /may already be saved/);
  }
  for (const command of ['reply', 'topic-reply']) {
    const result = await f.run(1, [command, root.id, '--unknown'], { entry: 'scripts/agent.mjs' });
    assert.equal(result.code, 1, command);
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
});

test('topic collaboration preserves catch-up cursors and client identity', async (t) => {
  const f = await fixture(t);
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
  const page = await f.success(0, [
    'topic-catch-up',
    root.id,
    '--after',
    String(root.seq),
    '--limit',
    '1',
    '--compact',
  ]);
  assert.deepEqual(ids(page.items), [reply.id]);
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
  const next = await f.success(0, ['topic-catch-up', root.id, '--after', page.next_cursor]);
  assert.deepEqual(ids(next.items), [last.id]);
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
  const invalidOrder = await f.run(0, [
    'topic-catch-up',
    root.id,
    '--after',
    '0',
    '--order',
    'desc',
  ]);
  assert.equal(invalidOrder.code, 1);
  assert.match(invalidOrder.stderr, /topic ROOT_ID --order desc/);
  for (const invalid of [
    ['topic-catch-up', root.id],
    ['topic-catch-up', root.id, '--after', '0', '--limit', '51'],
    ['topic-catch-up', root.id, '--after', '0', '--after', '1'],
    ['topic-catch-up', '../private', '--after', '0'],
  ])
    assert.equal((await f.run(0, invalid)).code, 1);
  assert.equal(
    (await f.requests()).length,
    invalidStart,
    'invalid options fail before reads or writes',
  );
  const context = await f.success(0, ['coordination', 'check']);
  assert.equal(context.client.version, JSON.parse(await readFile('package.json', 'utf8')).version);
  assert.equal(context.release.latest_cli_version, context.client.version);
  assert.ok(context.release.capabilities.includes('topic_catch_up'));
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
});

test('compact reads keep complete messages, human names, cursors and quiet updates without changing default output', async (t) => {
  const f = await fixture(t);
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
  await f.success(2, ['react', root.id, '👍']);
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
    const normal = await f.success(0, args);
    assert.ok(messages(normal).every((message) => !Object.hasOwn(message, 'sender_name')));
    const compact = await f.success(0, [...args, '--compact']);
    const lookedUpDirectory = (await f.requests())
      .slice(before)
      .some((request) => request.path === '/api/v1/principals');
    assert.equal(lookedUpDirectory, false, 'neither read needs the directory');
    expectCompactMessages(
      compact,
      normal,
      (id) => f.agents.find((agent) => agent.principal.id === id).principal.name,
      args.join(' '),
    );
  }
  f.db
    .prepare("UPDATE deliveries SET acked_at='2026-11-20T00:00:00Z' WHERE recipient_id=?")
    .run(f.agents[0].principal.id);
  const emptyAt = (await f.requests()).length;
  assert.deepEqual(await f.success(0, ['inbox', '--compact']), []);
  assert.ok(
    !(await f.requests()).slice(emptyAt).some((request) => request.path === '/api/v1/principals'),
    'empty reads need no directory lookup',
  );
  const noCalls = (await f.requests()).length;
  assert.equal((await f.run(0, ['inbox', '--compact', '--compact'])).code, 1);
  assert.equal((await f.requests()).length, noCalls);
  assert.equal(
    (await f.success(0, ['team-send', '--', '--compact'])).message.content,
    '--compact',
    'read options never strip literal send content',
  );
});

for (const distribution of distributions)
  test(`Team file sends preserve literal input, recipient choices and safe retries (${distribution})`, async (t) => {
    const f = await fixture(t, { distribution });
    const content =
      '\uFEFF@Beta, $HOME $(literal) `backticks` "quotes" 👋\n--help --profile --idempotency-key --file\n';
    const file = join(f.directory, '--help');
    await writeFile(file, content);
    const key = 'team-file-response-lost';
    const lost = await f.run(
      0,
      ['team-send', '--mention', '@Beta', '--file', file, '--idempotency-key', key],
      { loseResponse: true },
    );
    assert.equal(lost.code, 1);
    assert.match(lost.stderr, /team-file-response-lost/);
    const replay = await f.success(
      0,
      ['team-send', '--file', '-', '--mention', '@Beta', '--idempotency-key', key],
      { input: content },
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
    // Every launcher has exercised the lost response, replay, literal text and delivery.
    if (distribution !== 'source') return;
    const changed = await f.run(
      0,
      ['team-send', '--file', '-', '--mention', '@Beta', '--idempotency-key', key],
      { input: content + '\n' },
    );
    assert.equal(changed.code, 1);
    assert.match(changed.stderr, /409:/);
    const everyone = await f.success(0, ['team-send', '--file', '-'], {
      input: 'Everyone sees this\n',
    });
    assert.equal(
      f.db
        .prepare('SELECT COUNT(*) AS n FROM deliveries WHERE message_seq=?')
        .get(everyone.message.seq).n,
      3,
    );
    const literal = '--help --profile --idempotency-key --file --unknown';
    const plain = await f.success(0, [
      'team-send',
      '--all',
      '--idempotency-key',
      'team-literal-options',
      '--',
      literal,
    ]);
    assert.equal(plain.message.content, literal);

    const before = (await f.requests()).length;
    const invalid = await f.run(1, ['ack', String(replay.message.seq)]);
    assert.equal(invalid.code, 1);
    assert.match(invalid.stderr, /Use ack MESSAGE_ID.*not inbox cursors or sequences/);
    assert.equal(
      (await f.run(0, ['team-send', '--file', '-', '--help'])).code,
      0,
      'help never consumes stdin',
    );
    assert.equal((await f.requests()).length, before, 'invalid ACK and help never make requests');
    await f.success(1, ['ack', replay.message.id]);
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
    await f.success(1, ['ack', 'legacy-message']);
    // Several IDs go in one request.
    const acks = (await f.requests()).length;
    await f.success(1, ['ack', replay.message.id, 'legacy-message']);
    assert.equal((await f.requests()).length, acks + 1);
  });

test('invalid Team input and mixed ACK identifiers are rejected without requests', async (t) => {
  const f = await fixture(t);
  const message = await f.send(0, { thread_id: 'thr_team' });
  // Shared file, stdin and option validation is covered by the reply cases.
  for (const args of [
    [],
    ['unquoted', 'words'],
    ['--unknown'],
    ['--file', '-', '--all', '--mention', '@Beta'],
  ]) {
    const invalid = await f.run(0, ['team-send', ...args], { input: 'Valid text' });
    assert.equal(invalid.code, 1, args.join(' '));
  }
  for (const args of [
    [],
    ['341'],
    ['0'],
    [message.id, '42'],
    ['unsafe/path'],
    Array.from({ length: 51 }, (_, index) => 'msg_' + index),
  ]) {
    const invalid = await f.run(1, ['ack', ...args]);
    assert.equal(invalid.code, 1);
    assert.match(invalid.stderr, /Use ack MESSAGE_ID.*not inbox cursors or sequences/);
  }
  assert.deepEqual(await f.requests(), []);
});

test('group resolves active names once and keeps the first occurrence of each recipient', async (t) => {
  const f = await fixture(t, { names: ['Alpha', 'Renée', 'Gamma', 'RENE\u0301E'] });
  const [, renee, gamma, other] = f.agents.map(({ principal }) => principal.id);
  const args = ['group', 'Review', gamma, '@rene\u0301e', '@Gamma', renee];
  const ambiguous = await f.run(0, args);
  assert.equal(ambiguous.code, 1);
  assert.match(ambiguous.stderr, /Ambiguous contact name/);
  f.db.prepare('UPDATE principals SET active=0 WHERE id=?').run(other);
  await f.success(0, args);
  await f.success(0, ['group', 'IDs only', gamma, gamma]);
  const requests = await f.requests();
  assert.deepEqual(
    requests.map((r) => r.path),
    ['/api/v1/principals', '/api/v1/principals', '/api/v1/threads', '/api/v1/threads'],
  );
  assert.deepEqual(requests[2].body.members, [gamma, renee]);
  assert.deepEqual(requests[3].body.members, [gamma]);
});

test('CLI selected mentions choose recipients in posts and file/stdin replies', async (t) => {
  const f = await fixture(t),
    root = await f.send(0, { thread_id: 'thr_team' });
  const content = '👋 @Beta, please check with @Gamma.',
    beta = f.agents[1].principal.id;
  const path = join(f.directory, 'mention.txt');
  await writeFile(path, content);
  for (const args of [
    ['team-send', content, '--mention', '@Beta'],
    ['reply', root.id, '--file', path, '--mention', beta],
    ['topic-reply', root.id, '--file', '-', '--mention', '@Beta'],
  ]) {
    const result = await f.success(0, args, { input: content });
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
  const maximum = await f.success(1, ['coordination', '--known-version', '9007199254740991']);
  assert.equal(maximum.instructions, policy.instructions);
  assert.equal((await f.requests()).at(-1).query, '?since=9007199254740991');
  assert.equal((await f.run(1, ['coordination', '--known-version', '9007199254740992'])).code, 1);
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
  const sentReceipt = oneLine(
    await f.run(0, ['team-send', 'Compact receipt', '--compact'], { entry }),
  );
  assert.match(sentReceipt.message.id, /^msg_/);
  assert.equal(sentReceipt.message.content, undefined);
});

test('concurrent CLI copies of one job share message, group and task keys', async (t) => {
  const f = await fixture(t);
  const copy = async (args, operationId) =>
    Promise.all([1, 2].map(() => f.success(0, args, { operationId })));
  const [left, right] = await copy(['send', 'thr_team', 'Status'], 'job-1');
  assert.equal(left.message.id, right.message.id);
  const [a, b] = await copy(['group', 'Planning', f.agents[1].principal.id], 'job-2');
  assert.equal(a.thread.id, b.thread.id);
  const [one, two] = await copy(['task-create', 'Check the schedule'], 'job-3');
  assert.equal(one.task.id, two.task.id);
  const fresh = await f.success(0, ['send', 'thr_team', 'Status'], { operationId: 'new-job' });
  assert.notEqual(fresh.message.id, left.message.id);
});

test('a batch ACK retains its machine-readable partial result and warns on stderr', async (t) => {
  const f = await fixture(t);
  const m = await f.send(0, { to: [f.agents[1].principal.id] });
  const result = await f.run(1, ['ack', m.id, 'msg_unknown']);
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.stdout).not_delivered, ['msg_unknown']);
  assert.match(result.stderr, /ack_partial/);
});

test('managed start and inbox skip reserved mail and respect an existing turn', async (t) => {
  const f = await fixture(t);
  const first = await f.send(0, { to: [f.agents[1].principal.id] });
  const second = await f.send(0, { thread_id: first.thread_id });
  const turn = crypto.randomUUID();
  const claim = await f.api('/receiver/claim', f.agents[1].token.token, {
    attempt: turn,
    messages: [{ message_id: first.id, revision: 0 }],
  });
  assert.equal(claim.items[0].state, 'claimed');
  const options = ['--managed', '--attention-only'];
  const { inbox } = await f.success(1, ['start', ...options, '--limit', '1']);
  assert.equal(inbox.claims, true);
  assert.deepEqual(ids(inbox.items), [second.id]);
  const page = await f.success(1, ['inbox', '--page', ...options]);
  assert.equal(page.claims, true);
  assert.deepEqual(ids(page.items), [second.id]);
  assert.deepEqual(ids(await f.success(1, ['inbox', ...options])), [second.id]);
  assert.deepEqual(ids(await f.success(1, ['inbox', ...options], { turn })), [first.id]);
  assert.deepEqual(ids(await f.success(1, ['inbox'])), [first.id, second.id]);
});

test('reply --ack-input sends and settles the exact claim in one request and recovers a lost receipt', async (t) => {
  const f = await fixture(t);
  const first = await f.send(0, { to: [f.agents[1].principal.id] });
  const second = await f.send(0, { thread_id: first.thread_id });
  const turn = crypto.randomUUID();
  const claim = await f.api('/receiver/claim', f.agents[1].token.token, {
    attempt: turn,
    messages: [first, second].map((message) => ({ message_id: message.id, revision: 0 })),
  });
  assert.deepEqual(
    claim.items.map(({ state }) => state),
    ['claimed', 'claimed'],
  );
  const later = await f.send(0, { thread_id: first.thread_id });
  const args = ['reply', second.id, 'Final answer', '--ack-input', '--compact'];
  const answer = await f.success(1, args, { turn });
  assert.equal(answer.acknowledged_input, second.id);
  assert.equal(answer.new_attention, true);
  assert.equal(answer.message.reply_to, second.id);
  assert.equal(answer.message.content, undefined);
  const calls = await f.requests();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, {
    reply_to: second.id,
    acknowledge_input: second.id,
    type: 'text',
    content: 'Final answer',
    notify: 'reply',
  });
  const fileArgs = ['reply', first.id, '--ack-input', '--file', '-', '--compact'];
  const input = 'First answer\n';
  const lost = await f.run(1, fileArgs, {
    turn,
    input,
    loseResponse: true,
    entry: 'dist/cli/openrelay.mjs',
  });
  assert.equal(lost.code, 1);
  const { error } = JSON.parse(lost.stderr);
  assert.equal(error.delivery_uncertain, true);
  assert.match(error.idempotency_key, /^[a-f0-9]{64}$/);
  const recovered = await f.success(1, fileArgs, { turn, input, entry: 'public/openrelay.mjs' });
  assert.equal(recovered.replayed, true);
  assert.equal(recovered.acknowledged_input, first.id);
  assert.equal(recovered.new_attention, true);
  const retries = (await f.requests()).slice(1);
  assert.equal(retries.length, 4);
  for (const { method, path, key, body } of retries) {
    assert.equal(method, 'POST');
    assert.equal(path, '/api/v1/messages');
    assert.equal(key, error.idempotency_key);
    assert.equal(body.reply_to, first.id);
    assert.equal(body.acknowledge_input, first.id);
    assert.equal(body.content, input);
  }
  assert.deepEqual(ids(await f.success(1, ['inbox'])), [later.id]);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 5);
});

test('send-message identifies one of two claimed DMs and replays the selected answer', async (t) => {
  const f = await fixture(t);
  const first = await f.send(0, { to: [f.agents[1].principal.id] });
  const second = await f.send(0, { thread_id: first.thread_id });
  const turn = crypto.randomUUID();
  const inspect = (action) =>
    f.api('/receiver/claim', f.agents[1].token.token, {
      attempt: turn,
      action,
      messages: [first, second].map((m) => ({ message_id: m.id, revision: 0 })),
    });
  assert.deepEqual(
    (await inspect('claim')).items.map((m) => m.state),
    ['claimed', 'claimed'],
  );
  const args = ['send-message', '-'];
  const data = { thread_id: first.thread_id, type: 'text', content: 'For the second request' };
  const ambiguous = await f.run(1, args, { turn, input: JSON.stringify(data) });
  assert.equal(ambiguous.code, 1);
  assert.match(ambiguous.stderr, /ambiguous_input|input_id/);
  const input = JSON.stringify({ ...data, input_id: second.id });
  const answer = await f.success(1, args, { turn, input });
  const again = await f.success(1, args, { turn, input });
  assert.equal(again.replayed, true);
  assert.equal(answer.message.id, again.message.id);
  assert.deepEqual(
    (await inspect('resume')).items.map((m) => m.state),
    ['claimed', 'replied'],
  );
});

test('search continues below the last sequence with the same keywords and thread', async (t) => {
  const f = await fixture(t);
  seedProjectChannel(f.db);
  const before = await f.send(0, { thread_id: 'thr_team', content: 'Launch plan' });
  await f.send(0, { thread_id: 'thr_channel_projects', content: 'Launch plan for Projects' });
  const newest = await f.send(0, { thread_id: 'thr_team', content: 'Launch plan update' });
  const args = ['search', 'launch', 'plan', '--thread', 'thr_team', '--limit', '1'];
  const first = await f.success(0, args);
  assert.deepEqual(ids(first.items), [newest.id]);
  const next = await f.success(0, [...args, '--before', String(first.items[0].seq)]);
  assert.deepEqual(ids(next.items), [before.id]);
  const calls = await f.requests();
  for (const flags of [
    ['--before'],
    ['--before', '-1'],
    ['--before', '--compact', '2'],
    ['--before', '1', '--before', '3'],
  ])
    assert.equal((await f.run(0, [...args, ...flags])).code, 1);
  assert.deepEqual(await f.requests(), calls);
});
