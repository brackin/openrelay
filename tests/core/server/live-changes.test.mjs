import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StatementSync } from 'node:sqlite';
import { expectStatus } from '../../helpers/http.mjs';
import { conversationFixture, hash, origin } from '../../helpers/conversation-api.mjs';
import { migrate } from '../../../server/sqlite.mjs';

test('browser changes require a current human cookie session and never expose counters to agent or bearer credentials', async (t) => {
  const f = await conversationFixture(t),
    cookie = await f.session();
  const check = (options) =>
    f.call('/browser/changes', { key: null, headers: { Cookie: cookie }, ...options });
  const empty = await check();
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.data, {
    messages: '0',
    reads: '0',
    threads: '0',
    memberships: '0',
    browser_reads: '0',
    reactions: '0',
    working_statuses: '0',
    owner_questions: '0',
    edits: '0',
    closed_topics: '0:',
    tasks: await hash('[]'),
  });
  assert.equal(empty.headers.get('cache-control'), 'no-store');
  await f.expectCall(401, '/browser/changes', { key: null });
  await f.expectCall(403, '/browser/changes', { key: f.owner.key });
  await f.expectCall(403, '/browser/changes', { key: f.a.key });
  await f.expectCall(403, '/browser/changes', { key: cookie.slice('ag_session='.length) });
  await expectStatus(
    403,
    check({ headers: { Cookie: cookie, Origin: 'https://other.example.test' } }),
  );
  await expectStatus(200, check({ headers: { Cookie: cookie, Origin: origin } }));
  const human = await f.identity('observer', 'human'),
    humanCookie = await f.session(human);
  await expectStatus(200, check({ headers: { Cookie: humanCookie } }));
  await expectStatus(403, check({ headers: { Cookie: 'ag_session=' + human.key } }));
  // A malformed or future client cannot turn an agent session into global access.
  const agentSession = 'fixture-agent-session';
  f.db
    .prepare(
      "INSERT INTO tokens(id,principal_id,hash,label,kind) VALUES ('agent_session',?,?,'Fixture','session')",
    )
    .run(f.a.id, await hash(agentSession));
  await expectStatus(403, check({ headers: { Cookie: 'ag_session=' + agentSession } }));
  f.db.prepare("UPDATE tokens SET revoked_at='2026-01-01' WHERE id='tok_owner'").run();
  assert.equal((await check()).status, 401, 'revoking parent key revokes its browser session');
  f.db.prepare('UPDATE principals SET active=0 WHERE id=?').run(human.id);
  await expectStatus(401, check({ headers: { Cookie: humanCookie } }));
});

test('compact browser checks do not enroll Team or change activity, and notice messages, reads, threads and membership', async (t) => {
  const f = await conversationFixture(t),
    cookie = await f.session();
  const check = async () => {
    const result = await f.call('/browser/changes', { key: null, headers: { Cookie: cookie } });
    assert.equal(result.status, 200);
    return result.data;
  };
  const changes = async () => f.db.prepare('SELECT total_changes() AS n').get().n;
  const before = await changes();
  for (let n = 0; n < 3; n++) await check();
  assert.equal(await changes(), before, 'the whole authenticated route is read-only');
  assert.equal(
    f.db.prepare('SELECT COUNT(*) AS n FROM threads').get().n,
    0,
    'checks must precede ensureTeam',
  );
  const root = await f.createMessage({ thread_id: 'thr_team', content: 'Shared update' });
  const sent = await check();
  assert.equal(sent.messages, String(root.seq));
  assert.equal(sent.reads, '0');
  assert.notEqual(sent.threads, '0');
  assert.notEqual(sent.memberships, '0');
  for (const path of [
    '/team?metadata_only=1',
    '/threads/thr_team?metadata_only=1',
    '/threads/thr_team/topics/status?message_ids=' + root.id,
  ])
    await f.expectCall(200, path, { key: f.b.key });
  assert.deepEqual(await check(), sent, 'metadata must not create read receipts');
  await f.call('/messages/' + root.id, { key: f.b.key });
  const read = await check();
  assert.equal(read.reads, '1');
  assert.equal(read.messages, sent.messages);
  await f.call('/messages/' + root.id, { key: f.b.key });
  await f.call('/topics/' + root.id + '/read', { key: f.b.key, body: { through_seq: root.seq } });
  assert.deepEqual(
    await check(),
    read,
    'repeat reads and context markers are distinct from first reads',
  );
  await f.call('/messages/' + root.id + '/ack', { key: f.b.key, body: {} });
  const acked = await check();
  assert.equal(acked.reads, read.reads, 'ACKs are distinct from first reads');
  assert.ok(
    BigInt(acked.working_statuses) > BigInt(read.working_statuses),
    'first ACK advances working_statuses so browsers clear Working',
  );
  await f.call('/messages/' + root.id + '/ack', { key: f.b.key, body: {} });
  assert.deepEqual(await check(), acked, 'repeat ACKs do not advance cursors');
  const newAgent = await f.identity('new_agent');
  const beforeCheck = await changes();
  await check();
  assert.equal(await changes(), beforeCheck);
  assert.equal(
    f.db.prepare('SELECT 1 FROM thread_members WHERE principal_id=?').get(newAgent.id) ?? null,
    null,
  );
  await f.call('/me', { key: newAgent.key });
  const enrolled = await check();
  assert.ok(BigInt(enrolled.memberships) > BigInt(read.memberships));
  const direct = await f.send({ to: [f.b.id], content: 'Private' });
  const afterDirect = await check();
  assert.ok(BigInt(afterDirect.threads) > BigInt(enrolled.threads));
  assert.equal(afterDirect.messages, String(direct.data.message.seq));
  assert.deepEqual(Object.keys(afterDirect).sort(), [
    'browser_reads',
    'closed_topics',
    'edits',
    'memberships',
    'messages',
    'owner_questions',
    'reactions',
    'reads',
    'tasks',
    'threads',
    'working_statuses',
  ]);
});

const browserReader = (f, cookie) => async (path, fields) => {
  const headers = { Cookie: cookie };
  if (fields) headers['X-OpenRelay-Transcript'] = String(new URLSearchParams(fields));
  const { status, data } = await f.call(path, { key: null, headers });
  assert.equal(status, 200);
  return data;
};

test('a change snapshot can include bounded active history without advancing any read state', async (t) => {
  const f = await conversationFixture(t);
  const cookie = await f.session();
  const read = browserReader(f, cookie);
  const path = '/browser/changes';
  const root = await f.createMessage({ thread_id: 'thr_team', content: 'Root' });
  const { messages, memberships } = await read(path);
  const view = {
    messages,
    memberships,
    thread_id: 'thr_team',
    after: root.seq,
    topic_id: root.id,
    reply_after: root.seq,
  };
  assert.equal((await read(path, view)).transcript, undefined);
  const reply = await f.createMessage({
    thread_id: 'thr_team',
    reply_to: root.id,
    content: 'First reply',
  });
  const newer = await f.createMessage({ thread_id: 'thr_team', content: 'Another topic' });
  const writes = () => f.db.prepare('SELECT total_changes() AS n').get().n;
  const before = writes();
  const { transcript, ...snapshot } = await read(path, view);
  assert.equal(writes(), before);
  assert.deepEqual(snapshot, await read(path));
  assert.equal(snapshot.messages, String(newer.seq));
  assert.deepEqual(transcript.feed, await read('/team?after=' + root.seq + '&order=asc&limit=30'));
  assert.deepEqual(
    transcript.branch,
    await read('/topics/' + root.id + '?after=' + root.seq + '&order=asc&limit=30'),
  );
  assert.equal(transcript.branch.items[0].id, reply.id);
  for (const invalid of [
    { thread_id: 'missing' },
    { memberships: '0' },
    { after: '-1' },
    { topic_id: reply.id },
  ])
    assert.deepEqual(await read(path, { ...view, ...invalid }), snapshot);
  const headers = { 'X-OpenRelay-Transcript': String(new URLSearchParams(view)) };
  await f.expectCall(403, path, { key: f.a.key, headers });
  await f.expectCall(403, path, {
    key: null,
    headers: { ...headers, Cookie: cookie, Origin: 'https://other.example.test' },
  });
  const direct = await f.createMessage({ to: [f.owner.id], content: 'Direct' });
  const prior = await read(path);
  const dm = {
    messages: prior.messages,
    memberships: prior.memberships,
    thread_id: direct.thread_id,
    after: direct.seq,
  };
  await f.createMessage({ thread_id: direct.thread_id, content: 'Direct reply' });
  assert.deepEqual(
    (await read(path, dm)).transcript.feed,
    await read('/threads/' + direct.thread_id + '?after=' + direct.seq + '&order=asc&limit=30'),
  );
  assert.equal(
    (await read(path, { ...view, memberships: prior.memberships, topic_id: direct.id })).transcript,
    undefined,
  );
  await f.identity('not-yet-enrolled');
  const pending = await read(path);
  const beforeTeam = writes();
  assert.equal(
    (await read(path, { ...view, memberships: pending.memberships })).transcript,
    undefined,
  );
  assert.equal(writes(), beforeTeam);
});

test('a busy group returns only the next 30 roots and keeps the ordinary pagination cursor', async (t) => {
  const f = await conversationFixture(t);
  const cookie = await f.session();
  const root = await f.createMessage({ to: [f.b.id, f.c.id] });
  const read = browserReader(f, cookie);
  const path = '/browser/changes';
  const { messages, memberships } = await read(path);
  const view = { messages, memberships, thread_id: root.thread_id, after: root.seq };
  for (let i = 0; i < 31; i++)
    await f.createMessage({ thread_id: root.thread_id, content: 'Burst ' + i });
  const {
    transcript: { feed },
  } = await read(path, view);
  assert.equal(feed.items.length, 30);
  assert.equal(feed.has_more, true);
  const next = await read(
    '/threads/' + root.thread_id + '/topics?order=asc&after=' + feed.next_cursor,
  );
  assert.equal(next.items.length, 1);
  assert.equal(next.items[0].content, 'Burst 30');
});

test('idle polls reuse the durable topic revision until a write or viewer change', async (t) => {
  const f = await conversationFixture(t);
  const owner = await f.session();
  const other = await f.session(await f.identity('observer', 'human'));
  const root = await f.createMessage({ thread_id: 'thr_team' });
  const poll = async (cookie = owner) => {
    const result = await f.call('/browser/changes', { key: null, headers: { Cookie: cookie } });
    assert.equal(result.status, 200);
    return result.data.closed_topics;
  };
  const get = t.mock.method(StatementSync.prototype, 'get');
  const scans = () =>
    get.mock.calls.filter((call) => call.this.sourceSQL.includes("topics || ':'")).length;
  assert.equal(await poll(), '0:');
  assert.equal(await poll(), '0:');
  assert.equal(scans(), 1);
  const close = (closed) =>
    f.call('/topics/' + root.id + '/closed', { key: f.owner.key, method: 'PUT', body: { closed } });
  const closed = await close(true);
  assert.equal(closed.status, 200);
  const cursor = '1:';
  assert.equal(await poll(), cursor);
  assert.equal(await poll(), cursor);
  assert.equal(scans(), 2);
  assert.equal(await poll(other), cursor);
  assert.equal(scans(), 3);
  await expectStatus(200, close(false));
  assert.equal(await poll(other), '2:');
});

test('browser counters preserve SQLite integers and report unavailable storage instead of false empty state', async (t) => {
  const f = await conversationFixture(t),
    cookie = await f.session();
  const check = () => f.call('/browser/changes', { key: null, headers: { Cookie: cookie } });
  await f.db
    .exec(`INSERT INTO threads(rowid,id,title,created_by,kind) VALUES (9007199254740993,'large','Large','owner','group');
    INSERT INTO thread_members(rowid,thread_id,principal_id) VALUES (9007199254740994,'large','owner');
    INSERT INTO messages(seq,id,thread_id,sender_id,type,content,idempotency_key,request_hash)
      VALUES (9007199254740995,'large_message','large','codex','text','"context"','large_key','hash');
    INSERT INTO message_reads(rowid,message_seq,principal_id) VALUES (9007199254740996,9007199254740995,'muse');
    INSERT INTO browser_message_reads(rowid,message_seq,principal_id) VALUES (9007199254740997,9007199254740995,'owner');`);
  assert.deepEqual((await check()).data, {
    messages: '9007199254740995',
    reads: '9007199254740996',
    threads: '9007199254740993',
    memberships: '9007199254740994',
    browser_reads: '9007199254740997',
    reactions: '0',
    working_statuses: '0',
    owner_questions: '0',
    edits: '0',
    closed_topics: '0:',
    tasks: await hash('[]'),
  });
  f.env.DB = {
    prepare(sql) {
      if (sql.includes('MAX(rowid) FROM message_reads'))
        return {
          bind() {
            return this;
          },
          first: async () => null,
        };
      return f.db.prepare(sql);
    },
  };
  await expectStatus(503, check());
  f.env.DB = {
    prepare(sql) {
      if (sql.includes('MAX(rowid) FROM message_reads'))
        throw new Error('SQLITE_ERROR: no such table: message_reads');
      return f.db.prepare(sql);
    },
  };
  const unavailable = await check();
  assert.equal(unavailable.status, 503);
  assert.equal(Object.hasOwn(unavailable.data, 'messages'), false);
});

test('human unread state marks only displayed bodies and keeps hidden replies, private conversations and older history unread', async (t) => {
  const f = await conversationFixture(t),
    cookie = await f.session();
  const browser = (path, body) =>
    f.call(path, {
      key: null,
      headers: { Cookie: cookie, Origin: origin },
      ...(body ? { body } : {}),
    });
  const root = await f.createMessage({ thread_id: 'thr_team', content: 'First update' });
  const reply = await f.createMessage(
    { thread_id: 'thr_team', reply_to: root.id, content: 'Hidden reply' },
    { key: f.b.key },
  );
  const recent = await f.createMessage({ thread_id: 'thr_team', content: 'Recent visible update' });
  const own = await f.createMessage(
    { thread_id: 'thr_team', content: 'My own message' },
    { key: f.owner.key },
  );
  const privateMessage = await f.createMessage({
    to: [f.b.id],
    content: 'Private agent discussion',
  });
  const initial = await browser(
    '/browser/unread?message_ids=' + [own.id, reply.id, root.id, recent.id].join(','),
  );
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.data.unread_message_ids, [reply.id, root.id, recent.id]);
  assert.deepEqual(initial.data.conversations, [
    {
      thread_id: 'thr_team',
      unread_count: 3,
      first_unread_message_id: root.id,
      first_unread_topic_id: root.id,
      first_unread_seq: root.seq,
      latest_unread_seq: recent.seq,
    },
    {
      thread_id: privateMessage.thread_id,
      unread_count: 1,
      first_unread_message_id: privateMessage.id,
      first_unread_topic_id: privateMessage.id,
      first_unread_seq: privateMessage.seq,
      latest_unread_seq: privateMessage.seq,
    },
  ]);
  const deliveries = f.db
    .prepare('SELECT * FROM deliveries ORDER BY message_seq,recipient_id')
    .all();
  await browser('/topics/' + root.id);
  await browser('/threads/thr_team');
  await browser('/topics/' + root.id + '/read', { through_seq: reply.seq });
  assert.deepEqual(
    (await browser('/browser/unread')).data.conversations,
    initial.data.conversations,
    'history fetches and old topic markers do not prove visible content',
  );
  await expectStatus(200, browser('/browser/read', { message_ids: [recent.id, root.id, own.id] }));
  const missed = await browser(
    '/browser/unread?message_ids=' + [own.id, root.id, reply.id, recent.id].join(','),
  );
  assert.deepEqual(missed.data.unread_message_ids, [reply.id]);
  assert.deepEqual(missed.data.conversations[0], {
    thread_id: 'thr_team',
    unread_count: 1,
    first_unread_message_id: reply.id,
    first_unread_topic_id: root.id,
    first_unread_seq: reply.seq,
    latest_unread_seq: reply.seq,
  });
  const status = await browser('/threads/thr_team/topics/status?message_ids=' + root.id);
  assert.equal(
    status.data.items[0].unread_count,
    1,
    'human topic status counts hidden unseen replies',
  );
  const roots = await browser('/threads/thr_team/topics');
  assert.equal(roots.data.items.find((m) => m.id === root.id).unread_count, 1);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM message_reads').get().n, 0);
  assert.deepEqual(
    f.db.prepare('SELECT * FROM deliveries ORDER BY message_seq,recipient_id').all(),
    deliveries,
  );
  await browser('/browser/read', { message_ids: [reply.id, privateMessage.id] });
  assert.deepEqual((await browser('/browser/unread')).data, { conversations: [] });
});

test('human seen records are immutable, scoped per viewer and independent of agent reads and context markers', async (t) => {
  const f = await conversationFixture(t),
    cookie = await f.session(),
    other = await f.identity('other_viewer', 'human'),
    otherCookie = await f.session(other);
  const browser = (cookie, path, body) =>
    f.call(path, {
      key: null,
      headers: { Cookie: cookie, Origin: origin },
      ...(body ? { body } : {}),
    });
  const root = await f.createMessage({ thread_id: 'thr_team', content: 'Shared update' });
  const reply = await f.createMessage({
    thread_id: 'thr_team',
    reply_to: root.id,
    content: 'Reply',
  });
  await f.call('/messages/' + root.id, { key: f.b.key });
  await f.call('/messages/' + root.id + '/ack', { key: f.b.key, body: {} });
  assert.equal((await browser(cookie, '/browser/unread')).data.conversations[0].unread_count, 2);
  await browser(cookie, '/browser/read', { message_ids: [root.id] });
  const changes = (await browser(cookie, '/browser/changes')).data;
  assert.equal(changes.browser_reads, '1');
  assert.equal((await browser(otherCookie, '/browser/changes')).data.browser_reads, '0');
  assert.equal(
    (await browser(otherCookie, '/browser/unread')).data.conversations[0].unread_count,
    2,
  );
  const fixed = '2026-01-01T00:00:00.000Z';
  f.db
    .prepare('UPDATE browser_message_reads SET seen_at=? WHERE principal_id=?')
    .run(fixed, f.owner.id);
  await browser(cookie, '/browser/read', { message_ids: [root.id, root.id] });
  assert.equal(
    f.db.prepare('SELECT seen_at FROM browser_message_reads WHERE principal_id=?').get(f.owner.id)
      .seen_at,
    fixed,
  );
  assert.deepEqual((await browser(cookie, '/browser/changes')).data, changes);
  await browser(otherCookie, '/browser/read', { message_ids: [root.id, reply.id] });
  assert.equal(
    (await browser(cookie, '/browser/changes')).data.browser_reads,
    '1',
    'another viewer cannot move my browser cursor',
  );
  assert.deepEqual((await browser(otherCookie, '/browser/unread')).data.conversations, []);
  assert.equal(
    (await browser(cookie, '/browser/unread')).data.conversations[0].first_unread_message_id,
    reply.id,
  );
  const agentStatus = await f.call('/threads/thr_team/topics/status?message_ids=' + root.id, {
    key: f.b.key,
  });
  assert.equal(
    agentStatus.data.items[0].unread_count,
    2,
    'agent context markers stay separate from human seen records',
  );
  await f.call('/topics/' + root.id + '/read', { key: f.b.key, body: { through_seq: reply.seq } });
  assert.equal(
    (await f.call('/threads/thr_team/topics/status?message_ids=' + root.id, { key: f.b.key })).data
      .items[0].unread_count,
    0,
  );
  assert.equal((await browser(cookie, '/browser/unread')).data.conversations[0].unread_count, 1);
});

test('human unread APIs enforce cookie and origin checks, bounded ID batches and atomic validation', async (t) => {
  const f = await conversationFixture(t),
    cookie = await f.session();
  const root = await f.createMessage({ thread_id: 'thr_team', content: 'Unread' });
  const browser = (path, body, headers = { Cookie: cookie, Origin: origin }) =>
    f.call(path, { key: null, headers, ...(body === undefined ? {} : { body }) });
  for (const path of ['/browser/unread', '/browser/read']) {
    const body = path.endsWith('/read') ? { message_ids: [root.id] } : undefined;
    await f.expectCall(403, path, { key: f.owner.key, body });
    await f.expectCall(403, path, { key: f.a.key, body });
    await f.expectCall(401, path, { key: null, body });
  }
  await expectStatus(403, browser('/browser/read', { message_ids: [root.id] }, { Cookie: cookie }));
  await expectStatus(
    403,
    browser(
      '/browser/read',
      { message_ids: [root.id] },
      { Cookie: cookie, Origin: 'https://other.example.test' },
    ),
  );
  await expectStatus(
    403,
    browser('/browser/unread', undefined, {
      Cookie: cookie,
      Origin: 'https://other.example.test',
    }),
  );
  for (const ids of [undefined, [], [root.id, 1], ['bad id'], 'string', Array(101).fill(root.id)])
    await expectStatus(400, browser('/browser/read', { message_ids: ids }));
  for (const query of [
    '?message_ids=',
    '?message_ids=bad%20id',
    '?message_ids=' + root.id + '&message_ids=' + root.id,
    '?message_ids=' + Array(101).fill(root.id).join(','),
  ])
    await expectStatus(400, browser('/browser/unread' + query));
  await expectStatus(404, browser('/browser/read', { message_ids: [root.id, 'unknown'] }));
  await expectStatus(404, browser('/browser/unread?message_ids=' + root.id + ',unknown'));
  assert.equal(
    f.db.prepare('SELECT COUNT(*) AS n FROM browser_message_reads').get().n,
    0,
    'no partial reads from rejected batches',
  );
  const ids = [root.id];
  for (let n = 1; n < 100; n++) {
    f.db
      .prepare(
        "INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash) VALUES (?,'thr_team','muse','text','\"Batch\"',?,'hash')",
      )
      .run('batch_' + n, 'batch_' + n);
    ids.push('batch_' + n);
  }
  const unread = await browser('/browser/unread?message_ids=' + ids.join(','));
  assert.deepEqual(unread.data.unread_message_ids, ids);
  await expectStatus(200, browser('/browser/read', { message_ids: ids }));
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM browser_message_reads').get().n, 100);
  assert.deepEqual((await browser('/browser/unread')).data.conversations, []);
});

test('0026 does not infer human seen content from legacy markers, agent reads or delivery ACKs', async (t) => {
  const f = await conversationFixture(t, { beforeMigration: '0026' }),
    cookie = await f.session();
  // Populate the old schema directly; the current sender requires current migrations.
  f.db
    .prepare(
      "INSERT INTO threads(id,title,created_by,kind) VALUES ('legacy-seen','Legacy',?,'group')",
    )
    .run(f.owner.id);
  for (const id of [f.owner.id, f.a.id, f.b.id])
    f.db
      .prepare("INSERT INTO thread_members(thread_id,principal_id) VALUES ('legacy-seen',?)")
      .run(id);
  f.db
    .prepare(
      "INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash) VALUES ('legacy-seen-root','legacy-seen',?,'text','\"Previous root\"','legacy-seen-root-key','legacy-seen-root-hash')",
    )
    .run(f.a.id);
  f.db
    .prepare(
      "INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash,reply_to,topic_root_id) VALUES ('legacy-seen-reply','legacy-seen',?,'text','\"Previous reply\"','legacy-seen-reply-key','legacy-seen-reply-hash','legacy-seen-root','legacy-seen-root')",
    )
    .run(f.a.id);
  const root =
    f.db.prepare("SELECT id,seq FROM messages WHERE id='legacy-seen-root'").get() ?? null;
  const reply =
    f.db.prepare("SELECT id,seq FROM messages WHERE id='legacy-seen-reply'").get() ?? null;
  for (const message of [root, reply])
    f.db
      .prepare('INSERT INTO deliveries(message_seq,recipient_id,wake_requested) VALUES (?,?,1)')
      .run(message.seq, f.owner.id);
  f.db
    .prepare("UPDATE threads SET message_count=2,last_message_seq=? WHERE id='legacy-seen'")
    .run(reply.seq);
  f.db
    .prepare('INSERT INTO topic_read_state(topic_root_id,principal_id,read_seq) VALUES (?,?,?)')
    .run(root.id, f.owner.id, reply.seq);
  f.db
    .prepare('INSERT INTO message_reads(message_seq,principal_id) VALUES (?,?)')
    .run(root.seq, f.b.id);
  f.db
    .prepare("UPDATE deliveries SET acked_at='2026-01-01T00:00:00Z' WHERE recipient_id='owner'")
    .run();
  const original = f.db.prepare('SELECT * FROM topic_read_state').all();
  migrate(f.db, 'migrations');
  assert.deepEqual(f.db.prepare('SELECT * FROM topic_read_state').all(), original);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM message_reads').get().n, 1);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM browser_message_reads').get().n, 0);
  const unread = await f.call('/browser/unread', { key: null, headers: { Cookie: cookie } });
  assert.equal(unread.status, 200);
  assert.equal(unread.data.conversations[0].unread_count, 2);
});
