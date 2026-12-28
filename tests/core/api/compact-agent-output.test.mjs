import { test } from 'node:test';
import { StatementSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { expectCompactMessages } from '../../helpers/http.mjs';
import { conversationFixture } from '../../helpers/conversation-api.mjs';
const append = (path, query) => path + (path.includes('?') ? '&' : '?') + query;
const returnedMessages = (value) =>
  Array.isArray(value)
    ? value
    : [...(value.items ?? []), ...(value.topics?.items ?? []), ...(value.root ? [value.root] : [])];
const rows = (f, table) => f.db.prepare('SELECT * FROM ' + table).all();
const handling = (f) =>
  ['deliveries', 'topic_read_state', 'topic_followers', 'browser_message_reads'].map((table) =>
    rows(f, table),
  );
const okay = (result) => {
  assert.ok(result.status >= 200 && result.status < 300, JSON.stringify(result.data));
  return result.data;
};

async function seeded(t) {
  const f = await conversationFixture(t);
  const root = await f.createMessage({
    thread_id: 'thr_team',
    content: '@grok, preserve this complete body.\n' + '界'.repeat(1200),
    mentions: [f.b.id],
  });
  const reply = await f.createMessage(
    { thread_id: 'thr_team', reply_to: root.id, content: 'Which approach?' },
    f.c,
  );
  await f.createMessage({
    thread_id: 'thr_team',
    reply_to: reply.id,
    content: 'Full answer with the original reply target.',
  });
  await f.createMessage({ thread_id: 'thr_team', content: 'A second discussion.' });
  okay(
    await f.call(`/messages/${root.id}/reactions`, {
      key: f.c.key,
      method: 'PUT',
      body: { emoji: '👍' },
    }),
  );
  const task = okay(
    await f.call('/tasks', {
      body: {
        title: 'Follow up on the answer',
        requested_to: f.b.id,
        thread_id: 'thr_team',
        source_message_id: root.id,
        idempotency_key: 'compact-fixture-task',
      },
    }),
  ).task;
  return { ...f, root, task };
}

// Record executions so cached statements and their bound values are included.
function captureQueries(t) {
  const methods = ['get', 'all', 'run'].map((name) => t.mock.method(StatementSync.prototype, name));
  return () =>
    methods.flatMap(({ mock }) =>
      mock.calls.map((call) => ({ sql: call.this.sourceSQL, values: call.arguments })),
    );
}

const looksUpSenders = ({ sql }) =>
  /\bFROM\s+principals\b/i.test(sql) && /\bjson_each\s*\(/i.test(sql);

const routes = [
  ['inbox', () => '/inbox?limit=2&reaction_after=0'],
  ['thread', () => '/threads/thr_team?limit=2'],
  ['team', () => '/team?limit=2'],
  ['topics', () => '/threads/thr_team/topics?limit=2'],
  ['topic', (f) => `/topics/${f.root.id}?limit=2`],
  ['catch-up', (f) => `/topics/${f.root.id}/catch-up?after=0&limit=2`],
];

for (const [label, route] of routes)
  test(`${label}: compact API preserves actionable content, cursors and independent handling state`, async (t) => {
    const f = await seeded(t),
      path = route(f);
    const normal = okay(await f.call(path, { key: f.b.key }));
    assert.deepEqual(
      okay(await f.call(append(path, 'compact=0'), { key: f.b.key })),
      normal,
      'explicit full output remains the default contract',
    );
    assert.ok(
      returnedMessages(normal).some((message) => Object.hasOwn(message, 'idempotency_key')),
    );
    f.db.prepare('DELETE FROM message_reads').run();
    const before = handling(f);
    const queries = captureQueries(t);
    const compact = okay(await f.call(append(path, 'compact=1'), { key: f.b.key }));
    const names = queries().filter(looksUpSenders);
    const messages = returnedMessages(compact),
      originals = returnedMessages(normal);
    expectCompactMessages(compact, normal, (id) => id, label);
    assert.deepEqual(
      handling(f),
      before,
      'retrieval does not ACK, follow, mark a topic read, or mark human seen state',
    );
    const receiptSeqs = rows(f, 'message_reads')
      .filter((row) => row.principal_id === f.b.id)
      .map((row) => row.message_seq)
      .sort((a, b) => a - b);
    assert.deepEqual(
      receiptSeqs,
      [
        ...new Set(
          messages.filter((message) => message.sender_id !== f.b.id).map((message) => message.seq),
        ),
      ].sort((a, b) => a - b),
    );
    assert.ok(
      JSON.stringify(compact).length < JSON.stringify(normal).length,
      'compact response reduces actual serialized output',
    );

    assert.equal(
      names.length,
      originals.some((message) => typeof message.sender_name !== 'string') ? 1 : 0,
      'responses that already carry sender names need no lookup',
    );
    for (const query of names) {
      const boundIds = query.values.flatMap((value) => {
        try {
          const parsed = JSON.parse(value);
          return Array.isArray(parsed) ? parsed : [];
        } catch {
          return [];
        }
      });
      assert.equal(new Set(boundIds).size, boundIds.length, 'each sender is resolved once');
      assert.ok(boundIds.length > 0);
      assert.ok(
        boundIds.every((id) => messages.some((message) => message.sender_id === id)),
        'only returned senders enter the name query',
      );
    }
    if (label === 'inbox') {
      assert.ok(compact.task_updates.items.some((task) => task.id === f.task.id));
    }
  });

test('invalid or duplicate compact flags fail before recording any content retrieval', async (t) => {
  const f = await seeded(t),
    before = handling(f);
  assert.deepEqual(rows(f, 'message_reads'), []);
  for (const [, route] of routes)
    for (const query of [
      'compact=',
      'compact=true',
      'compact=2',
      'compact=1&compact=0',
      'compact=1&compact=1',
    ]) {
      const result = await f.call(append(route(f), query), { key: f.b.key });
      assert.equal(result.status, 400, route(f) + '&' + query);
      assert.deepEqual(rows(f, 'message_reads'), []);
      assert.deepEqual(handling(f), before);
    }
});

test('compact reads never expose unrelated private messages or resolve their senders', async (t) => {
  const f = await seeded(t),
    outsider = await f.identity('private_sender_marker');
  const secret = await f.createMessage({ to: [f.a.id], content: 'private_body_marker' }, outsider);
  const before = handling(f);
  const queries = captureQueries(t);
  for (const [, route] of routes) {
    const result = okay(await f.call(append(route(f), 'compact=1'), { key: f.b.key }));
    const encoded = JSON.stringify(result);
    for (const hidden of [outsider.id, secret.id, secret.thread_id, 'private_body_marker'])
      assert.equal(encoded.includes(hidden), false);
  }
  for (const path of [
    `/threads/${secret.thread_id}`,
    `/threads/${secret.thread_id}/topics`,
    `/topics/${secret.id}`,
    `/topics/${secret.id}/catch-up`,
  ])
    await f.expectCall(404, path + '?compact=1', { key: f.b.key });
  for (const { sql, values } of queries().filter(looksUpSenders))
    assert.equal(JSON.stringify(values).includes(outsider.id), false, sql);
  assert.deepEqual(handling(f), before);
  assert.equal(
    rows(f, 'message_reads').some(
      (row) => row.message_seq === secret.seq && row.principal_id === f.b.id,
    ),
    false,
  );
});

test('empty compact pages preserve continuation and hints without resolving the contact directory', async (t) => {
  const f = await conversationFixture(t);
  const queries = captureQueries(t);
  for (const path of [
    '/inbox?compact=1&after=0',
    '/threads/thr_team?compact=1&after=0',
    '/team?compact=1&after=0',
    '/threads/thr_team/topics?compact=1&after=0',
  ]) {
    const value = okay(await f.call(path, { key: f.b.key })),
      page = value.topics ?? value;
    assert.deepEqual(page.items, []);
    assert.equal(page.next_cursor, '0');
    assert.equal(page.has_more, false);
    if (path.startsWith('/inbox')) {
      assert.deepEqual(value.task_updates.items, []);
      assert.ok(value.reaction_updates.next_cursor !== undefined);
    }
  }
  assert.equal(queries().some(looksUpSenders), false);
  assert.deepEqual(rows(f, 'message_reads'), []);
});

test('compact direct conversations keep viewer-relative titles and metadata-only reads do not retrieve bodies', async (t) => {
  const f = await conversationFixture(t);
  const message = await f.createMessage({
    to: [f.b.id],
    content: 'A private message whose body metadata-only reads must not retrieve.',
  });
  const path = '/threads/' + message.thread_id,
    before = handling(f);
  const viewers = [
    [f.a, f.b],
    [f.b, f.a],
  ];
  for (const [viewer, peer] of viewers) {
    const metadata = okay(await f.call(path + '?compact=1&metadata_only=1', { key: viewer.key }));
    assert.deepEqual(metadata, {
      thread: { id: message.thread_id, title: peer.id, kind: 'direct' },
    });
  }
  const team = okay(await f.call('/team?compact=1&metadata_only=1', { key: f.b.key }));
  assert.deepEqual(team, { thread: { id: 'thr_team', title: 'Team', kind: 'group' } });
  for (const route of [path, '/team'])
    for (const flags of ['compact=invalid', 'compact=1&compact=0'])
      await f.expectCall(400, route + '?metadata_only=1&' + flags, { key: f.b.key });
  assert.deepEqual(
    rows(f, 'message_reads'),
    [],
    'metadata and rejected options create no retrieval receipts',
  );
  assert.deepEqual(handling(f), before);

  for (const [viewer, peer] of viewers) {
    const page = okay(await f.call(path + '?compact=1', { key: viewer.key }));
    assert.deepEqual(page.thread, { id: message.thread_id, title: peer.id, kind: 'direct' });
    assert.equal(page.items[0].content, message.content);
    assert.equal(page.items[0].sender_name, f.a.id);
  }
  assert.deepEqual(
    rows(f, 'message_reads').map((row) => ({
      message_seq: row.message_seq,
      principal_id: row.principal_id,
    })),
    [{ message_seq: message.seq, principal_id: f.b.id }],
  );
  assert.deepEqual(
    handling(f),
    before,
    'retrieval remains separate from handling in direct conversations',
  );
});

test('inbox include_updates=0 omits only quiet hints and avoids their queries while preserving delivery and reaction cursors', async (t) => {
  const f = await seeded(t);
  const path = '/inbox?limit=1&reaction_after=0&reaction_limit=1&compact=1';
  const normal = okay(await f.call(path, { key: f.b.key }));
  const seen = handling(f);
  const queries = captureQueries(t);
  const quiet = okay(await f.call(path + '&include_updates=0', { key: f.b.key }));
  const { task_updates, ...expected } = normal;
  assert.ok(task_updates.items.length);
  assert.deepEqual(quiet, expected);
  assert.deepEqual(handling(f), seen);
  assert.equal(
    queries().some(({ sql }) => /\bworkspace_tasks\b/i.test(sql)),
    false,
    'suppressed hints do no extra lookup',
  );
  assert.deepEqual(okay(await f.call(path + '&include_updates=1', { key: f.b.key })), normal);
  for (const query of [
    'include_updates=true',
    'include_updates=',
    'include_updates=0&include_updates=1',
  ]) {
    f.db.prepare('DELETE FROM message_reads').run();
    await f.expectCall(400, '/inbox?' + query, { key: f.b.key });
    assert.deepEqual(
      rows(f, 'message_reads'),
      [],
      'bad hint controls fail before content retrieval',
    );
  }
});
