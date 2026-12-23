import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cliFixture } from '../../helpers/cli.mjs';

test('bounded page reads and full backlog drains preserve sequence across restart and ack', async (t) => {
  const messages = Array.from({ length: 237 }, (_, i) => ({
    id: 'msg_' + (i + 1),
    seq: i + 1,
    created_at: '2026-10-13T00:00:00Z',
    content: i ? 'small' : '界'.repeat(5461),
  }));
  const acked = new Set(),
    calls = [],
    queries = [];
  let stuck = false;
  const { run: invoke } = await cliFixture(t, (req, res) => {
    const url = new URL(req.url, 'http://fixture');
    calls.push(url.pathname);
    queries.push(url.search);
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname.endsWith('/ack')) {
      acked.add(url.pathname.split('/').at(-2));
      res.end('{}');
      return;
    }
    if (url.pathname === '/api/v1/me') {
      res.end(JSON.stringify({ principal: { id: 'agent', kind: 'agent' } }));
      return;
    }
    if (url.pathname === '/api/v1/probe') {
      res.end(JSON.stringify({ agent: { id: 'agent' }, pending: true, membership_cursor: '0' }));
      return;
    }
    const after = Number(url.searchParams.get('after')),
      pending = messages.filter(
        (m) =>
          m.seq > after &&
          !acked.has(m.id) &&
          (url.searchParams.get('attention_only') !== '1' || m.seq % 2 === 0),
      ),
      items = pending.slice(0, 81);
    res.end(
      JSON.stringify({
        items,
        next_cursor: stuck ? '0' : String(items.at(-1)?.seq ?? after),
        has_more: pending.length > items.length,
        ...(url.pathname === '/api/v1/inbox'
          ? {
              reaction_updates: {
                items: [],
                next_cursor: url.searchParams.get('reaction_after') ?? '0',
                has_more: false,
              },
            }
          : {}),
      }),
    );
  });
  const run = async (...args) => {
    const { code, stdout, stderr } = await invoke(args, 'cli/openrelay.mjs');
    if (code !== 0) throw new Error(stderr);
    return JSON.parse(stdout);
  };
  assert.deepEqual(
    (await run('inbox')).map((m) => m.id),
    messages.map((m) => m.id),
  );
  assert.equal(calls.length, 3);
  assert.equal((await run('chats', '--page')).items.length, 81);
  assert.equal(calls.at(-1), '/api/v1/threads');
  const first = await run('inbox', '--page');
  assert.equal(first.items.length, 81);
  assert.equal(first.next_cursor, '81');
  assert.equal(first.has_more, true);
  assert.deepEqual(
    (await run('inbox', '--page')).items,
    first.items,
    'restart before ack replays all pending items',
  );
  await run('ack', first.items[0].id);
  assert.equal(
    (await run('inbox', '--page')).items[0].seq,
    2,
    'restart after explicit ack excludes only acknowledged input',
  );
  const second = await run('inbox', '--page', '--after', first.next_cursor);
  assert.equal(second.items[0].seq, 82);
  assert.equal((await run('thread', 'thr_fixture', '--page', '--after', '81')).items[0].seq, 82);
  const addressed = messages.filter((m) => m.seq % 2 === 0);
  assert.deepEqual(
    (await run('inbox', '--attention-only')).map((m) => m.id),
    addressed.map((m) => m.id),
  );
  assert.ok(queries.at(-1).includes('attention_only=1'));
  const attentionPage = await run('inbox', '--page', '--attention-only');
  assert.equal(attentionPage.items.length, 81);
  assert.deepEqual(
    (
      await run('inbox', '--attention-only', '--page', '--after', attentionPage.next_cursor)
    ).items.map((m) => m.id),
    addressed.slice(81).map((m) => m.id),
  );
  await run('probe');
  assert.equal(queries.at(-1), '');
  await run('probe', '--attention-only');
  assert.equal(queries.at(-1), '?attention_only=1');
  assert.equal(
    (await run('summary', '--once', '--attention-only')).pending_count,
    addressed.length,
  );
  for (const command of ['inbox', 'probe', 'summary'])
    await assert.rejects(run(command, '--attention-only', '--attention-only'), /once/);
  await assert.rejects(run('probe', '--all'), /Use probe/);
  stuck = true;
  await assert.rejects(run('inbox'), /Pagination did not advance/);
  await assert.rejects(run('inbox', '--page', '--after', 'bad'), /bounded page/);
});

test('bounded inbox, thread and chat limits reject malformed options before requests and compact JSON preserves exact content', async (t) => {
  const content = '  Context with whitespace\n\nUnicode 界 👋 and "quotes"\t\n';
  const messages = Array.from({ length: 13 }, (_, index) => ({
    id: 'msg_' + (index + 1),
    seq: index + 1,
    thread_id: 'thr_fixture',
    sender_id: 'agt_fixture',
    sender_name: 'Fixture',
    content,
  }));
  const requests = [];
  const { run: invoke } = await cliFixture(t, (req, res) => {
    const url = new URL(req.url, 'http://fixture');
    requests.push(url);
    const after = Number(url.searchParams.get('after') ?? 0),
      limit = Number(url.searchParams.get('limit'));
    const remaining = messages.filter((item) => item.seq > after),
      items = remaining.slice(0, limit);
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        items,
        next_cursor: String(items.at(-1)?.seq ?? after),
        has_more: remaining.length > items.length,
        ...(url.pathname.endsWith('/inbox')
          ? { reaction_updates: { items: [], next_cursor: '0', has_more: false } }
          : {}),
      }),
    );
  });
  for (const executable of [
    'cli/openrelay.mjs',
    'dist/cli/openrelay.mjs',
    'public/openrelay.mjs',
  ]) {
    const run = async (args) => {
      const { code, stdout, stderr } = await invoke(args, executable);
      assert.equal(code, 0, stderr);
      return stdout;
    };
    for (const [command, ...positionals] of [['inbox'], ['thread', 'thr_fixture'], ['chats']]) {
      const suffix = command === 'inbox' ? ['--reaction-after', '0'] : [];
      const first = JSON.parse(
        await run([command, ...positionals, '--page', '--limit', '10', ...suffix]),
      );
      assert.equal(first.items.length, 10);
      assert.equal(first.has_more, true);
      assert.equal(first.next_cursor, '10');
      assert.equal(requests.at(-1).searchParams.get('limit'), '10');
      const output = await run([
        command,
        ...positionals,
        '--limit',
        '10',
        '--after',
        first.next_cursor,
        '--page',
        '--compact',
        ...suffix,
      ]);
      const second = JSON.parse(output);
      assert.equal(output, JSON.stringify(second) + '\n');
      assert.deepEqual(
        second.items.map((item) => item.id),
        ['msg_11', 'msg_12', 'msg_13'],
      );
      assert.ok(second.items.every((item) => item.content === content));
      assert.equal(second.has_more, false);
      assert.equal(second.next_cursor, '13');
      await run([command, ...positionals, '--page', ...suffix]);
      assert.equal(
        requests.at(-1).searchParams.get('limit'),
        '100',
        'the compatibility default remains 100',
      );
      const count = requests.length;
      assert.equal(
        (await invoke([command, ...positionals, '--page', '--limit', '101', ...suffix], executable))
          .code,
        1,
      );
      if (executable === 'cli/openrelay.mjs') {
        for (const flags of [
          ['--limit', '1'],
          ['--page', '--limit'],
          ['--page', '--limit', '0'],
          ['--page', '--limit', '1.5'],
          ['--page', '--page'],
          ['--page', '--limit', '1', '--limit', '2'],
          ['--page', '--after', '0', '--after', '1'],
          ['--page', '--after', '-1'],
          ['--page', '--after', '9007199254740992'],
          ['--page', '--after', '9223372036854775808'],
          ['--page', '--compact', '--compact'],
        ])
          assert.equal(
            (await invoke([command, ...positionals, ...flags, ...suffix], executable)).code,
            1,
            flags.join(' '),
          );
      }
      assert.equal(requests.length, count, 'invalid options must fail before any network request');
    }
  }
});
