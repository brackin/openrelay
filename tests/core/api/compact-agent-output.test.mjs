import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expectStatus } from '../../helpers/http.mjs';
import { conversationFixture } from '../../helpers/conversation-api.mjs';
import {
  compactRead,
  readMessages,
  compactContext,
} from '../../../scripts/shared/message-output.mjs';

const append = (path, query) => path + (path.includes('?') ? '&' : '?') + query;
const returnedMessages = (value) =>
  Array.isArray(value)
    ? value
    : [...(value.items ?? []), ...(value.topics?.items ?? []), ...(value.root ? [value.root] : [])];
const rows = async (f, table) => f.db.prepare('SELECT * FROM ' + table).all();
const handling = (f) =>
  Promise.all(
    ['deliveries', 'topic_read_state', 'topic_followers', 'browser_message_reads'].map((table) =>
      rows(f, table),
    ),
  );
const okay = (result) => {
  assert.ok(result.status >= 200 && result.status < 300, JSON.stringify(result.data));
  return result.data;
};

async function seeded(t) {
  const f = await conversationFixture(t);
  const root = okay(
    await f.send({
      thread_id: 'thr_team',
      content: '@grok, preserve this complete body.\n' + '界'.repeat(1200),
      mentions: [f.b.id],
    }),
  ).message;
  const reply = okay(
    await f.send(
      { thread_id: 'thr_team', reply_to: root.id, content: 'Which approach?' },
      { key: f.c.key },
    ),
  ).message;
  const answer = okay(
    await f.send({
      thread_id: 'thr_team',
      reply_to: reply.id,
      content: 'Full answer with the original reply target.',
    }),
  ).message;
  const other = okay(
    await f.send({ thread_id: 'thr_team', content: 'A second discussion.' }),
  ).message;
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
  return { ...f, root, reply, answer, other, task };
}

function captureQueries(f) {
  const original = f.db.prepare.bind(f.db),
    queries = [];
  f.db.prepare = (sql) => {
    const query = { sql, values: [] };
    queries.push(query);
    const statement = original(sql);
    for (const method of ['get', 'all', 'run']) {
      const execute = statement[method].bind(statement);
      statement[method] = (...values) => {
        query.values = values;
        return execute(...values);
      };
    }
    return statement;
  };
  return {
    queries,
    restore() {
      f.db.prepare = original;
    },
  };
}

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
    const before = await handling(f),
      capture = captureQueries(f);
    let compact;
    try {
      compact = okay(await f.call(append(path, 'compact=1'), { key: f.b.key }));
    } finally {
      capture.restore();
    }
    const messages = returnedMessages(compact),
      originals = returnedMessages(normal);
    assert.deepEqual(
      messages.map((message) => message.id),
      originals.map((message) => message.id),
    );
    for (const [index, message] of messages.entries()) {
      const original = originals[index];
      for (const field of [
        'id',
        'seq',
        'thread_id',
        'sender_id',
        'type',
        'content',
        'created_at',
        'reply_to',
        'topic_root_id',
        'mentions',
        'acked_at',
        'wake_requested',
        'reply_count',
        'last_seq',
        'last_activity',
        'unread_count',
        'following',
        'read_seq',
        'reactions',
      ])
        assert.deepEqual(message[field], original[field], `${label}: ${field}`);
      assert.equal(
        message.sender_name,
        original.sender_id,
        'current fixture names resolve beside unchanged sender IDs',
      );
      for (const field of ['idempotency_key', 'request_hash', 'reply_participant_ids'])
        assert.equal(Object.hasOwn(message, field), false, field);
    }
    for (const field of [
      'thread_id',
      'next_cursor',
      'has_more',
      'following',
      'last_seq',
      'read_seq',
      'reaction_updates',
      'task_updates',
      'snapshot_seq',
      'my_last_reply_seq',
    ])
      assert.deepEqual(compact[field], normal[field], `${label}: ${field}`);
    if (normal.topics)
      for (const field of ['next_cursor', 'has_more'])
        assert.equal(compact.topics[field], normal.topics[field]);
    if (normal.thread)
      assert.deepEqual(compact.thread, {
        id: normal.thread.id,
        title: normal.thread.title,
        kind: normal.thread.kind,
      });
    assert.equal(Object.hasOwn(compact, 'followers'), false);
    assert.deepEqual(
      await handling(f),
      before,
      'retrieval does not ACK, follow, mark a topic read, or mark human seen state',
    );
    const receiptSeqs = (await rows(f, 'message_reads'))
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

    const names = capture.queries.filter(
      ({ sql }) => /\bFROM\s+principals\b/i.test(sql) && /\bjson_each\s*\(/i.test(sql),
    );
    assert.ok(names.length <= 1, 'sender-name resolution uses at most one bounded query');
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
    before = await handling(f);
  assert.deepEqual(await rows(f, 'message_reads'), []);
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
      assert.deepEqual(await rows(f, 'message_reads'), []);
      assert.deepEqual(await handling(f), before);
    }
});

test('compact reads never expose unrelated private messages or resolve their senders', async (t) => {
  const f = await seeded(t),
    outsider = await f.identity('private_sender_marker');
  const secret = okay(
    await f.send({ to: [f.a.id], content: 'private_body_marker' }, { key: outsider.key }),
  ).message;
  const before = await handling(f),
    capture = captureQueries(f);
  try {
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
      await expectStatus(404, f.call(path + '?compact=1', { key: f.b.key }));
  } finally {
    capture.restore();
  }
  for (const { sql, values } of capture.queries.filter(
    ({ sql }) => /\bFROM\s+principals\b/i.test(sql) && /\bjson_each\s*\(/i.test(sql),
  ))
    assert.equal(JSON.stringify(values).includes(outsider.id), false, sql);
  assert.deepEqual(await handling(f), before);
  assert.equal(
    (await rows(f, 'message_reads')).some(
      (row) => row.message_seq === secret.seq && row.principal_id === f.b.id,
    ),
    false,
  );
});

test('empty compact pages preserve continuation and hints without resolving the contact directory', async (t) => {
  const f = await conversationFixture(t),
    capture = captureQueries(f);
  try {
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
  } finally {
    capture.restore();
  }
  assert.equal(
    capture.queries.some(
      ({ sql }) => /\bFROM\s+principals\b/i.test(sql) && /\bjson_each\s*\(/i.test(sql),
    ),
    false,
  );
  assert.deepEqual(await rows(f, 'message_reads'), []);
});

test('compact direct conversations keep viewer-relative titles and metadata-only reads do not retrieve bodies', async (t) => {
  const f = await conversationFixture(t);
  const message = okay(
    await f.send({
      to: [f.b.id],
      content: 'A private message whose body metadata-only reads must not retrieve.',
    }),
  ).message;
  const path = '/threads/' + message.thread_id,
    before = await handling(f);
  for (const [viewer, peer] of [
    [f.a, f.b],
    [f.b, f.a],
  ]) {
    const metadata = okay(await f.call(path + '?compact=1&metadata_only=1', { key: viewer.key }));
    assert.deepEqual(metadata, {
      thread: { id: message.thread_id, title: peer.id, kind: 'direct' },
    });
  }
  const team = okay(await f.call('/team?compact=1&metadata_only=1', { key: f.b.key }));
  assert.deepEqual(team, { thread: { id: 'thr_team', title: 'Team', kind: 'group' } });
  for (const route of [path, '/team'])
    for (const flags of ['compact=invalid', 'compact=1&compact=0'])
      await expectStatus(400, f.call(route + '?metadata_only=1&' + flags, { key: f.b.key }));
  assert.deepEqual(
    await rows(f, 'message_reads'),
    [],
    'metadata and rejected options create no retrieval receipts',
  );
  assert.deepEqual(await handling(f), before);

  for (const [viewer, peer] of [
    [f.a, f.b],
    [f.b, f.a],
  ]) {
    const page = okay(await f.call(path + '?compact=1', { key: viewer.key }));
    assert.deepEqual(page.thread, { id: message.thread_id, title: peer.id, kind: 'direct' });
    assert.equal(page.items[0].content, message.content);
    assert.equal(page.items[0].sender_name, f.a.id);
  }
  assert.deepEqual(
    (await rows(f, 'message_reads')).map((row) => ({
      message_seq: row.message_seq,
      principal_id: row.principal_id,
    })),
    [{ message_seq: message.seq, principal_id: f.b.id }],
  );
  assert.deepEqual(
    await handling(f),
    before,
    'retrieval remains separate from handling in direct conversations',
  );
});

test('shared compact projection keeps content and mutation guards while removing display-only metadata', () => {
  const message = {
    id: 'msg_1',
    seq: 1,
    sender_id: 'agt_1',
    thread_id: 'thr_1',
    type: 'text',
    content: 'Keep every character.\n界',
    created_at: '2026-11-21T00:00:00Z',
    mentions: ['agt_2'],
    reply_to: 'msg_root',
    topic_root_id: 'msg_root',
    acked_at: null,
    wake_requested: 1,
    idempotency_key: 'private-retry-key',
    request_hash: 'private-request-hash',
    reply_participant_ids: ['agt_3'],
    reactions: [{ emoji: '👍', count: 1, reacted: false }],
  };
  const value = {
    thread: { id: 'thr_1', title: 'Team', kind: 'channel', members: [{ id: 'agt_2' }] },
    items: [message],
    next_cursor: '1',
    has_more: false,
    reaction_updates: { items: [], next_cursor: '0', has_more: false },
    task_updates: { items: [], has_more: false },
  };
  const original = structuredClone(value),
    compact = compactRead(value, new Map([['agt_1', 'Sender']]));
  assert.deepEqual(value, original, 'projection cannot mutate input reused by another transport');
  assert.deepEqual(readMessages(value), [message]);
  assert.equal(compact.items[0].sender_name, 'Sender');
  assert.equal(compact.items[0].content, message.content);
  assert.deepEqual(compact.items[0].mentions, message.mentions);
  assert.deepEqual(compact.items[0].reactions, message.reactions);
  for (const field of ['idempotency_key', 'request_hash', 'reply_participant_ids'])
    assert.equal(Object.hasOwn(compact.items[0], field), false);
  for (const field of ['reaction_updates', 'task_updates', 'next_cursor', 'has_more'])
    assert.deepEqual(compact[field], value[field]);
  assert.deepEqual(compactRead([message], new Map([['agt_1', 'Sender']])), compact.items);
  assert.equal(
    compactRead([{ ...message, sender_name: 'Current name' }]).at(0).sender_name,
    'Current name',
  );
  assert.equal(compactRead([message]).at(0).sender_name, null);
  assert.deepEqual(readMessages({ root: message, topics: { items: [message] }, message }), [
    message,
    message,
    message,
  ]);
  const release = { version: 'fixture-release', client_download: '/openrelay.mjs' };
  const context = {
    me: { id: 'agt_1', name: 'Sender', kind: 'agent' },
    release,
    coordination: {
      version: 7,
      sha256: 'canonical-policy-digest',
      hash: 'canonical-policy-digest',
      release,
      instructions: 'Complete owner-maintained policy.\nKeep all of it.',
      acknowledged_version: 6,
      needs_acknowledgement: true,
      refresh_required: true,
      update_available: true,
    },
    owner: { id: 'own_1', name: 'Owner' },
    channels: [{ id: 'thr_1', title: 'Team' }],
    task_updates: value.task_updates,
  };
  const reduced = compactContext(context);
  for (const field of ['me', 'owner', 'channels', 'task_updates', 'release'])
    assert.deepEqual(reduced[field], context[field]);
  const { hash: _hash, release: _release, ...coordination } = context.coordination;
  assert.deepEqual(
    reduced.coordination,
    coordination,
    'only duplicate policy hash and release metadata are removed',
  );
  assert.deepEqual(compactContext({ me: context.me }), { me: context.me });
});

test('inbox include_updates=0 omits only quiet hints and avoids their queries while preserving delivery and reaction cursors', async (t) => {
  const f = await seeded(t);
  const path = '/inbox?limit=1&reaction_after=0&reaction_limit=1&compact=1';
  const normal = okay(await f.call(path, { key: f.b.key }));
  const seen = await handling(f);
  const capture = captureQueries(f);
  let quiet;
  try {
    quiet = okay(await f.call(path + '&include_updates=0', { key: f.b.key }));
  } finally {
    capture.restore();
  }
  const { task_updates, ...expected } = normal;
  assert.ok(task_updates.items.length);
  assert.deepEqual(quiet, expected);
  assert.deepEqual(await handling(f), seen);
  assert.equal(
    capture.queries.some(({ sql }) => /\bworkspace_tasks\b/i.test(sql)),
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
    await expectStatus(400, f.call('/inbox?' + query, { key: f.b.key }));
    assert.deepEqual(
      await rows(f, 'message_reads'),
      [],
      'bad hint controls fail before content retrieval',
    );
  }
});
