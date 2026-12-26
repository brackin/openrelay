import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expectStatus } from '../../helpers/http.mjs';
import { conversationFixture, hash, origin } from '../../helpers/conversation-api.mjs';

async function fixture(t) {
  const f = await conversationFixture(t),
    cookie = await f.session();
  const call = (path = '/browser/notifications', options = {}) =>
    f.call(path, {
      key: null,
      headers: { Cookie: cookie, ...(options.body ? { Origin: origin } : {}), ...options.headers },
      ...options,
    });
  return { ...f, cookie, browser: call };
}

test('notification feeds require a valid human cookie and do not enroll channels or mark content read', async (t) => {
  const f = await fixture(t);
  const before = f.db.prepare('SELECT total_changes() AS n').get() ?? null;
  const empty = await f.browser();
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.data, {
    items: [],
    unread_count: 0,
    latest_seq: '0',
    next_cursor: '0',
    has_more: false,
  });
  assert.equal(empty.headers.get('cache-control'), 'no-store');
  assert.deepEqual(f.db.prepare('SELECT total_changes() AS n').get() ?? null, before);
  await expectStatus(401, f.call('/browser/notifications', { key: null }));
  for (const key of [f.owner.key, f.a.key, f.cookie.slice('ag_session='.length)])
    await expectStatus(403, f.call('/browser/notifications', { key }));
  assert.equal(
    (await f.browser(undefined, { headers: { Cookie: f.cookie, Origin: 'https://foreign.test' } }))
      .status,
    403,
  );
  f.db
    .prepare(
      "INSERT INTO tokens(id,principal_id,hash,label,kind) VALUES ('agent_session',?,?,'Fixture','session')",
    )
    .run(f.a.id, await hash('agent-session'));
  await expectStatus(
    403,
    f.browser(undefined, { headers: { Cookie: 'ag_session=agent-session' } }),
  );
  f.db.prepare("UPDATE tokens SET revoked_at='2026-01-01' WHERE id='tok_owner'").run();
  await expectStatus(401, f.browser());
});

test('only addressed attention messages appear, with correct direct titles, bounded previews and independent read state', async (t) => {
  const f = await fixture(t);
  const shared = (await f.send({ thread_id: 'thr_team', content: 'Everyone sees this' })).data
    .message;
  await f.send(
    {
      thread_id: 'thr_team',
      reply_to: shared.id,
      mentions: [f.a.id],
      content: 'Only Muse needs to answer',
    },
    { key: f.b.key },
  );
  const mentioned = (
    await f.send({ thread_id: 'thr_team', mentions: [f.owner.id], content: 'Question for you' })
  ).data.message;
  const direct = (
    await f.send({ to: [f.owner.id], content: '🙂'.repeat(260) + '\n<script>not markup</script>' })
  ).data.message;
  await f.send({ to: [f.b.id], content: 'An observed bot conversation' });
  await f.send({ thread_id: 'thr_team', content: 'My own message' }, { key: f.owner.key });
  const quiet = (await f.send({ thread_id: 'thr_team', content: 'Historical quiet delivery' })).data
    .message;
  f.db
    .prepare('UPDATE deliveries SET wake_requested=0 WHERE recipient_id=? AND message_seq=?')
    .run(f.owner.id, quiet.seq);
  await f.call('/messages/' + mentioned.id + '/ack', { key: f.owner.key, body: {} });
  const feed = await f.browser();
  assert.equal(feed.status, 200);
  assert.deepEqual(
    feed.data.items.map((item) => item.id),
    [direct.id, mentioned.id, shared.id],
  );
  assert.equal(feed.data.unread_count, 3, 'delivery ACK does not mean the human saw it');
  assert.equal(feed.data.latest_seq, String(direct.seq));
  assert.deepEqual(feed.data.items[0].sender, { id: f.a.id, name: f.a.id, kind: 'agent' });
  assert.deepEqual(feed.data.items[0].conversation, { title: f.a.id, kind: 'direct' });
  assert.equal(Array.from(feed.data.items[0].preview).length, 240);
  assert.equal(feed.data.items[0].topic_root_id, null);
  assert.equal(feed.data.items[0].read_at, null);
  assert.equal(typeof feed.data.items[0].seq, 'string');
  await f.browser('/browser/read', { body: { message_ids: [direct.id] } });
  const read = await f.browser();
  assert.equal(read.data.unread_count, 2);
  assert.ok(read.data.items[0].read_at);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM message_reads').get().n, 0);
});

test('notification pagination retains replies and stable sequence cursors during newer arrivals', async (t) => {
  const f = await fixture(t);
  const root = (await f.send({ thread_id: 'thr_random', content: 'A root' })).data.message;
  const reply = (
    await f.send({ thread_id: 'thr_random', reply_to: root.id, content: 'A reply\n  with spacing' })
  ).data.message;
  const third = (
    await f.send({ thread_id: 'thr_random', reply_to: reply.id, content: 'A nested API reply' })
  ).data.message;
  const first = await f.browser('/browser/notifications?limit=2');
  assert.deepEqual(
    first.data.items.map((item) => item.id),
    [third.id, reply.id],
  );
  assert.equal(first.data.items[0].topic_root_id, root.id);
  assert.equal(first.data.items[1].preview, 'A reply with spacing');
  assert.equal(first.data.has_more, true);
  const newer = (await f.send({ thread_id: 'thr_team', content: 'A later arrival' })).data.message;
  const second = await f.browser('/browser/notifications?limit=2&before=' + first.data.next_cursor);
  assert.deepEqual(
    second.data.items.map((item) => item.id),
    [root.id],
  );
  assert.equal(second.data.has_more, false);
  assert.equal(second.data.latest_seq, String(newer.seq));
  for (const query of [
    'limit=0',
    'limit=101',
    'limit=abc',
    'limit=1&limit=2',
    'before=-1',
    'before=01',
    'before=1&before=2',
    'before=9223372036854775808',
  ])
    assert.equal((await f.browser('/browser/notifications?' + query)).status, 400, query);
});

test('unread pages reach older unread notifications beyond newer read rows without changing the all feed or read state', async (t) => {
  const f = await fixture(t),
    older = [];
  for (let i = 0; i < 3; i++)
    older.push((await f.send({ thread_id: 'thr_team', content: 'Unread ' + i })).data.message);
  // A client-side filter of one all-items page would miss every unread item.
  f.db
    .prepare(`WITH RECURSIVE recent(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM recent WHERE n<105)
    INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash)
      SELECT 'recent_read_'||n,'thr_team',?,'text','"Already seen"','recent_read_'||n,'fixture' FROM recent`)
    .run(f.a.id);
  f.db
    .prepare(`INSERT INTO deliveries(recipient_id,message_seq,wake_requested)
    SELECT ?,seq,1 FROM messages WHERE id LIKE 'recent_read_%'`)
    .run(f.owner.id);
  f.db
    .prepare(`INSERT INTO browser_message_reads(message_seq,principal_id)
    SELECT seq,? FROM messages WHERE id LIKE 'recent_read_%'`)
    .run(f.owner.id);
  const snapshot = async () => ({
    seen: f.db
      .prepare('SELECT * FROM browser_message_reads ORDER BY message_seq,principal_id')
      .all(),
    agent_reads: f.db.prepare('SELECT * FROM message_reads').all(),
    deliveries: f.db.prepare('SELECT * FROM deliveries ORDER BY message_seq,recipient_id').all(),
    topic_reads: f.db.prepare('SELECT * FROM topic_read_state').all(),
  });
  const before = await snapshot();
  const all = await f.browser('/browser/notifications?limit=100');
  assert.equal(all.data.items.length, 100);
  assert.ok(all.data.items.every((item) => item.read_at));
  assert.equal(all.data.unread_count, 3);
  assert.deepEqual(
    (await f.browser('/browser/notifications?limit=100&unread_only=false')).data,
    all.data,
  );
  const first = await f.browser('/browser/notifications?unread_only=true&limit=2');
  assert.equal(first.status, 200);
  assert.deepEqual(
    first.data.items.map((item) => item.id),
    [older[2].id, older[1].id],
  );
  assert.ok(first.data.items.every((item) => item.read_at === null));
  assert.equal(
    first.data.latest_seq,
    all.data.latest_seq,
    'the snapshot remains the latest addressed message, including read messages',
  );
  assert.equal(first.data.unread_count, 3);
  assert.equal(first.data.has_more, true);
  assert.equal(first.data.next_cursor, String(older[1].seq));
  const second = await f.browser(
    '/browser/notifications?unread_only=true&limit=2&before=' + first.data.next_cursor,
  );
  assert.deepEqual(
    second.data.items.map((item) => item.id),
    [older[0].id],
  );
  assert.equal(second.data.next_cursor, String(older[0].seq));
  assert.equal(second.data.has_more, false);
  assert.equal(
    second.data.unread_count,
    3,
    'unread_count is global rather than the remaining page count',
  );
  const empty = await f.browser(
    '/browser/notifications?unread_only=true&before=' + second.data.next_cursor,
  );
  assert.deepEqual(empty.data.items, []);
  assert.equal(empty.data.has_more, false);
  assert.equal(empty.data.next_cursor, second.data.next_cursor);
  assert.equal(empty.data.latest_seq, all.data.latest_seq);
  assert.equal(empty.data.unread_count, 3);
  assert.deepEqual(
    await snapshot(),
    before,
    'both feed modes leave human seen state, agent retrieval and ACKs unchanged',
  );

  const arrival = (await f.send({ thread_id: 'thr_team', content: 'Arrived after the page' })).data
    .message;
  const continued = await f.browser(
    '/browser/notifications?unread_only=true&before=' + first.data.next_cursor,
  );
  assert.deepEqual(
    continued.data.items.map((item) => item.id),
    [older[0].id],
  );
  assert.equal(continued.data.latest_seq, String(arrival.seq));
  assert.equal(continued.data.unread_count, 4);
  const marked = await f.browser('/browser/notifications/read', {
    body: { through_seq: first.data.latest_seq },
  });
  assert.equal(marked.data.marked_read, 3);
  const remaining = await f.browser('/browser/notifications?unread_only=true');
  assert.deepEqual(
    remaining.data.items.map((item) => item.id),
    [arrival.id],
  );
  assert.equal(remaining.data.unread_count, 1, 'snapshot read leaves a later arrival unread');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM message_reads').get().n, 0);
  assert.equal(
    f.db.prepare('SELECT COUNT(*) AS n FROM deliveries WHERE acked_at IS NOT NULL').get().n,
    0,
  );
});

test('only unread pages cap the SQLite lookahead at the global unread count', async (t) => {
  const f = await fixture(t);
  const seen = (await f.send({ thread_id: 'thr_team' })).data.message;
  await f.browser('/browser/read', { body: { message_ids: [seen.id] } });
  for (let i = 0; i < 3; i++) await f.send({ thread_id: 'thr_team' });

  // An oversized limit returns the same rows but scans older seen deliveries to exhaustion.
  const prepare = f.db.prepare.bind(f.db);
  const limits = [];
  f.db.prepare = (sql) => {
    const statement = prepare(sql);
    if (!sql.includes('AS conversation_title')) return statement;
    const all = statement.all.bind(statement);
    statement.all = (...values) => {
      limits.push(values.at(-1));
      return all(...values);
    };
    return statement;
  };
  const page = async (query, expectedLimit) => {
    const { status, data } = await f.browser('/browser/notifications?' + query);
    assert.equal(status, 200);
    assert.deepEqual(limits.splice(0), [expectedLimit], query);
    assert.equal(data.unread_count, 3);
    return data;
  };
  const history = await page('limit=3', 4);
  assert.equal(history.has_more, true, 'the fourth item is seen');
  const exact = await page('unread_only=true&limit=3', 3);
  assert.deepEqual(exact, { ...history, has_more: false });
  assert.deepEqual(await page('unread_only=true&limit=20', 3), exact);
  const first = await page('unread_only=true&limit=1', 2);
  assert.equal(first.has_more, true);
  const older = await page('unread_only=true&limit=20&before=' + first.next_cursor, 3);
  assert.deepEqual(older, { ...exact, items: exact.items.slice(1) });
});

test('unread filtering validates one explicit boolean and preserves the identity fence', async (t) => {
  const f = await fixture(t);
  const before = f.db.prepare('SELECT total_changes() AS n').get() ?? null;
  for (const query of [
    'unread_only=',
    'unread_only=1',
    'unread_only=0',
    'unread_only=TRUE',
    'unread_only=null',
    'unread_only=true&unread_only=false',
    'unread_only=true&unread_only=true',
  ]) {
    const result = await f.browser('/browser/notifications?' + query);
    assert.equal(result.status, 400, query);
    assert.equal(result.data.error.code, 'invalid_field');
  }
  await expectStatus(
    409,
    f.browser('/browser/notifications?unread_only=true&expected_principal_id=another-human'),
  );
  assert.deepEqual((await f.browser('/browser/notifications?unread_only=true')).data, {
    items: [],
    unread_count: 0,
    latest_seq: '0',
    next_cursor: '0',
    has_more: false,
  });
  assert.deepEqual(f.db.prepare('SELECT total_changes() AS n').get() ?? null, before);
});

test('mark notifications read uses a snapshot cutoff and never changes other messages, identities or ACKs', async (t) => {
  const f = await fixture(t),
    human = await f.identity('viewer', 'human'),
    humanCookie = await f.session(human);
  const root = (await f.send({ to: [f.owner.id, human.id], content: 'Before the menu opened' }))
    .data.message;
  const hidden = (await f.send({ to: [f.b.id], content: 'Owner can observe but was not notified' }))
    .data.message;
  const cutoff = (await f.browser()).data.latest_seq;
  const arrival = (await f.send({ thread_id: root.thread_id, content: 'After the menu opened' }))
    .data.message;
  await expectStatus(
    403,
    f.browser('/browser/notifications/read', {
      body: { through_seq: cutoff },
      headers: { Cookie: f.cookie },
    }),
  );
  await expectStatus(
    400,
    f.browser('/browser/notifications/read', {
      body: { through_seq: String(arrival.seq + 1) },
    }),
  );
  await expectStatus(
    400,
    f.browser('/browser/notifications/read', { body: { through_seq: Number(cutoff) } }),
  );
  const marked = await f.browser('/browser/notifications/read', { body: { through_seq: cutoff } });
  assert.deepEqual(marked.data, { ok: true, marked_read: 1 });
  assert.deepEqual(
    (await f.browser('/browser/notifications/read', { body: { through_seq: cutoff } })).data,
    { ok: true, marked_read: 0 },
  );
  assert.equal((await f.browser()).data.unread_count, 1);
  assert.equal(
    f.db
      .prepare('SELECT COUNT(*) AS n FROM browser_message_reads WHERE message_seq=?')
      .get(hidden.seq).n,
    0,
  );
  assert.equal(
    f.db.prepare('SELECT COUNT(*) AS n FROM deliveries WHERE acked_at IS NOT NULL').get().n,
    0,
  );
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM message_reads').get().n, 0);
  const viewer = await f.call('/browser/notifications', {
    key: null,
    headers: { Cookie: humanCookie },
  });
  assert.equal(viewer.data.unread_count, 2);
  assert.ok(viewer.data.items.some((item) => item.id === root.id && item.read_at === null));
});

test('notification cursors stay exact beyond JavaScript safe integers', async (t) => {
  const f = await fixture(t);
  const root = (await f.send({ thread_id: 'thr_team', content: 'First' })).data.message;
  f.db.prepare("UPDATE sqlite_sequence SET seq=9007199254740992 WHERE name='messages'").run();
  // Insert without returning the row through the legacy numeric message API.
  f.db
    .prepare(`INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash)
    VALUES('msg_big','thr_team',?,'text','"Exact cursor"','big','fixture')`)
    .run(f.a.id);
  f.db
    .prepare(
      `INSERT INTO deliveries(recipient_id,message_seq,wake_requested) SELECT ?,seq,1 FROM messages WHERE id='msg_big'`,
    )
    .run(f.owner.id);
  const feed = await f.browser('/browser/notifications?limit=1');
  assert.equal(feed.data.latest_seq, '9007199254740993');
  assert.equal(feed.data.next_cursor, '9007199254740993');
  assert.equal(
    (await f.browser('/browser/notifications?before=' + feed.data.next_cursor)).data.items[0].id,
    root.id,
  );
  assert.deepEqual(
    (await f.browser('/browser/notifications?limit=1&unread_only=true')).data,
    feed.data,
  );
  assert.equal(
    (await f.browser('/browser/notifications?unread_only=true&before=' + feed.data.next_cursor))
      .data.items[0].id,
    root.id,
  );
  assert.equal(
    (
      await f.browser('/browser/notifications/read', {
        body: { through_seq: feed.data.latest_seq },
      })
    ).data.marked_read,
    2,
  );
});

test('expected identity fences notification reads and writes across a browser account switch', async (t) => {
  const f = await fixture(t);
  const root = (await f.send({ thread_id: 'thr_team', content: 'Read only for this identity' }))
    .data.message;
  await expectStatus(409, f.browser('/browser/notifications?expected_principal_id=another-human'));
  await expectStatus(200, f.browser('/browser/notifications?expected_principal_id=' + f.owner.id));
  await expectStatus(
    400,
    f.browser('/browser/notifications?expected_principal_id=owner&expected_principal_id=owner'),
  );
  const denied = await f.browser('/browser/notifications/read', {
    body: { through_seq: String(root.seq), expected_principal_id: 'another-human' },
  });
  assert.equal(denied.status, 409);
  assert.equal((await f.browser()).data.unread_count, 1);
  const accepted = await f.browser('/browser/notifications/read', {
    body: { through_seq: String(root.seq), expected_principal_id: f.owner.id },
  });
  assert.deepEqual(accepted.data, { ok: true, marked_read: 1 });
});

test('notification pages use ordered recipient cursors without sorting the full message history', async (t) => {
  const f = await fixture(t),
    prepare = f.db.prepare.bind(f.db),
    queries = [];
  const root = (await f.send({ thread_id: 'thr_team', content: 'An indexed notification' })).data
    .message;
  f.db.prepare = (sql) => {
    if (sql.includes('AS sender_id')) queries.push(sql);
    return prepare(sql);
  };
  await f.browser('/browser/notifications?limit=1');
  await f.browser('/browser/notifications?limit=1&before=' + root.seq);
  assert.equal(queries.length, 2);
  assert.match(queries[1], /AND d\.message_seq<CAST\(\? AS INTEGER\)/);
  for (const [index, query] of queries.entries()) {
    const plan = prepare('EXPLAIN QUERY PLAN ' + query).all(
      f.owner.id,
      f.owner.id,
      f.owner.id,
      String(root.seq),
      ...(index ? [String(root.seq)] : []),
      2,
    );
    assert.ok(
      plan.every((row) => row.parent !== 0 || !/TEMP B-TREE FOR ORDER BY/.test(row.detail)),
      'a bounded page must not sort every historical recipient delivery',
    );
  }
});

test('bell previews use the same plain text and useful attachment captions as push', async (t) => {
  const f = await fixture(t);
  const cases = [
    {
      type: 'text',
      content: '## Ready\n**Plan** and [notes](https://example.test)',
      preview: 'Ready Plan and notes',
    },
    {
      type: 'artifact',
      content: { url: 'https://example.test/report.pdf', name: 'Quarterly report' },
      preview: 'Quarterly report',
    },
  ];
  const expected = new Map();
  for (const item of cases) {
    const sent = await f.send({ thread_id: 'thr_team', type: item.type, content: item.content });
    assert.equal(sent.status, 201, JSON.stringify(sent.data));
    expected.set(sent.data.message.id, item.preview);
  }
  const feed = await f.browser();
  assert.equal(feed.status, 200);
  for (const item of feed.data.items) assert.equal(item.preview, expected.get(item.id));
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM browser_message_reads').get().n, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM message_reads').get().n, 0);
});

test('opening a topic marks only its bounded human snapshot and never agent deliveries', async (t) => {
  const f = await fixture(t);
  const root = (await f.send({ thread_id: 'thr_team', content: 'Read this topic' })).data.message;
  const first = (
    await f.send({ thread_id: 'thr_team', reply_to: root.id, content: 'Existing reply' })
  ).data.message;
  const later = (await f.send({ thread_id: 'thr_team', reply_to: root.id, content: 'Later reply' }))
    .data.message;
  const other = (await f.send({ thread_id: 'thr_team', content: 'Another topic' })).data.message;
  const body = { topic_id: root.id, through_seq: first.seq };
  await expectStatus(403, f.call('/browser/read', { key: f.a.key, body }));
  await expectStatus(400, f.browser('/browser/read', { body: { ...body, through_seq: -1 } }));
  await expectStatus(404, f.browser('/browser/read', { body: { ...body, topic_id: first.id } }));
  await expectStatus(200, f.browser('/browser/read', { body }));
  const feed = (await f.browser()).data;
  assert.ok(
    feed.items.find((item) => item.id === first.id).read_at,
    'existing replies through the cutoff are seen',
  );
  // The root is seen only when actually shown; later replies and other topics stay unread.
  for (const message of [root, later, other])
    assert.equal(feed.items.find((item) => item.id === message.id).read_at, null);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM message_reads').get().n, 0);
  assert.equal(
    f.db.prepare('SELECT COUNT(*) AS n FROM deliveries WHERE acked_at IS NOT NULL').get().n,
    0,
  );
});
