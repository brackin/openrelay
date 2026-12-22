import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seedLegacyDirect, conversationFixture, origin } from './helpers/conversation-api.mjs';
import { EMOJI_GROUPS } from '../public/emoji-data.js';
import { migrate } from '../server/sqlite.mjs';

const react = (f, message, emoji, { key = f.b.key, method = 'PUT', ...options } = {}) =>
  f.call('/messages/' + message.id + '/reactions', { key, method, body: { emoji }, ...options });
const get = (f, message, key = f.a.key) =>
  f.call('/messages/' + message.id + '/reactions', { key });
const rows = async (f, table) =>
  f.db
    .prepare('SELECT * FROM ' + table)
    .all()
    .map((row) => ({ ...row }));
async function unchangedState(f) {
  const result = {};
  for (const table of [
    'messages',
    'deliveries',
    'message_reads',
    'browser_message_reads',
    'topic_read_state',
    'topic_followers',
    'native_wake_queue',
    'mcp_event_queue',
  ]) {
    if (
      f.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table) ??
      null
    )
      result[table] = await rows(f, table);
  }
  return result;
}

test('reaction mutations are caller-scoped and idempotent, canonicalize Unicode, and never deliver, read, ACK or wake', async (t) => {
  const f = await conversationFixture(t),
    cookie = await f.session();
  const message = (await f.send({ thread_id: 'thr_team' })).data.message;
  const changes = async () =>
    (await f.call('/browser/changes', { key: null, headers: { Cookie: cookie } })).data;
  const before = await unchangedState(f),
    initial = await changes();
  const first = await react(f, message, '❤');
  assert.equal(first.status, 200);
  assert.deepEqual(first.data, {
    message_id: message.id,
    reactions: [
      {
        emoji: '❤️',
        count: 1,
        reacted: true,
        reactors: [{ principal_id: f.b.id, name: f.b.id, kind: 'agent' }],
      },
    ],
  });
  const added = await changes();
  assert.equal(added.reactions, '1');
  assert.deepEqual({ ...added, reactions: initial.reactions }, initial);
  assert.deepEqual((await react(f, message, '❤️')).data, first.data);
  assert.deepEqual(await changes(), added);
  assert.equal((await get(f, message)).data.reactions[0].reacted, false);
  await react(f, message, '❤️', { key: f.c.key });
  assert.equal((await get(f, message)).data.reactions[0].count, 2);
  await react(f, message, '❤', { method: 'DELETE' });
  assert.deepEqual(
    (await get(f, message)).data.reactions[0].reactors.map((p) => p.principal_id),
    [f.c.id],
  );
  await react(f, message, '❤️', { key: f.c.key, method: 'DELETE' });
  assert.deepEqual((await get(f, message)).data.reactions, []);
  const removed = await changes();
  assert.equal(removed.reactions, '4', 'last removal cannot erase the revision');
  await react(f, message, '❤️', { method: 'DELETE' });
  assert.deepEqual(await changes(), removed);
  for (const emoji of ['👩🏽‍💻', '🇬🇧', '1️⃣', '👨‍👩‍👧‍👦', '‼'])
    assert.equal((await react(f, message, emoji)).status, 200, emoji);
  assert.equal((await get(f, message)).data.reactions.length, 5);
  assert.deepEqual(await unchangedState(f), before);
  assert.equal((await rows(f, 'reaction_events')).length, 9);
});

test('reaction access preserves private history and rejects observers, inactive identities, spoofing and hostile cookie writes', async (t) => {
  const f = await conversationFixture(t),
    cookie = await f.session();
  const privateMessage = (await f.send({ to: [f.b.id] })).data.message;
  for (const method of ['GET', 'PUT', 'DELETE']) {
    const options = {
      key: f.c.key,
      method,
      ...(method === 'GET' ? {} : { body: { emoji: '👍' } }),
    };
    const denied = await f.call('/messages/' + privateMessage.id + '/reactions', options);
    const unknown = await f.call('/messages/does_not_exist/reactions', options);
    assert.equal(denied.status, 404);
    assert.deepEqual(denied.data.error.code, unknown.data.error.code);
  }
  assert.equal((await get(f, privateMessage, f.owner.key)).status, 200);
  for (const method of ['PUT', 'DELETE'])
    assert.equal((await react(f, privateMessage, '👍', { method, key: f.owner.key })).status, 403);
  const shared = (await f.send({ thread_id: 'thr_team' })).data.message;
  for (const emoji of [
    '',
    'text',
    '👍👍',
    '<img src=x onerror=alert(1)>',
    'A',
    '1',
    '👍 ',
    '\u200d',
    'a'.repeat(65),
  ])
    assert.equal((await react(f, shared, emoji)).status, 400, emoji);
  assert.equal(
    (await react(f, shared, '👍', { body: { emoji: '👍', principal_id: f.a.id } })).status,
    400,
  );
  assert.equal(
    (await react(f, shared, '👍', { key: null, headers: { Cookie: cookie } })).status,
    403,
  );
  assert.equal(
    (
      await react(f, shared, '👍', {
        key: null,
        headers: { Cookie: cookie, Origin: 'https://hostile.test' },
      })
    ).status,
    403,
  );
  assert.equal(
    (await react(f, shared, '👍', { key: null, headers: { Cookie: cookie, Origin: origin } }))
      .status,
    200,
  );
  f.db.prepare('UPDATE principals SET active=0 WHERE id=?').run(f.b.id);
  assert.equal((await react(f, shared, '👍')).status, 401);
});

test('reaction mutations recheck membership and active identity at the write boundary', async (t) => {
  for (const method of ['PUT', 'DELETE'])
    for (const revoke of ['membership', 'identity'])
      await t.test(`${method}: revoked ${revoke}`, async (t) => {
        const f = await conversationFixture(t),
          message = (await f.send({ to: [f.b.id] })).data.message;
        if (method === 'DELETE') assert.equal((await react(f, message, '👍')).status, 200);
        const before = {
          reactions: await rows(f, 'message_reactions'),
          events: await rows(f, 'reaction_events'),
        };
        let intercepted = false;
        const result = await f.callDuringBody(
          '/messages/' + message.id + '/reactions',
          { key: f.b.key, method, body: { emoji: '👍' } },
          async () => {
            intercepted = true;
            if (revoke === 'membership')
              f.db
                .prepare('DELETE FROM thread_members WHERE thread_id=? AND principal_id=?')
                .run(message.thread_id, f.b.id);
            else f.db.prepare('UPDATE principals SET active=0 WHERE id=?').run(f.b.id);
          },
        );
        assert.equal(intercepted, true);
        assert.equal(result.status, 404, JSON.stringify(result.data));
        assert.deepEqual(await rows(f, 'message_reactions'), before.reactions);
        assert.deepEqual(
          await rows(f, 'reaction_events'),
          before.events,
          'denied writes must not append quiet updates',
        );
      });
});

test('batch metadata is bounded, all-or-nothing and side-effect-free', async (t) => {
  const f = await conversationFixture(t);
  const first = (await f.send({ thread_id: 'thr_team' })).data.message;
  const second = (await f.send({ thread_id: 'thr_team' })).data.message;
  const direct = (await f.send({ to: [f.b.id] })).data.message;
  await react(f, first, '👍');
  const before = await unchangedState(f);
  const result = await f.call(
    '/threads/thr_team/reactions?message_ids=' + [second.id, first.id, first.id].join(','),
    { key: f.c.key },
  );
  assert.equal(result.status, 200);
  assert.deepEqual(
    result.data.items.map((item) => item.message_id),
    [second.id, first.id],
  );
  assert.equal(result.data.items[1].reactions[0].reacted, false);
  assert.equal((await f.call('/threads/thr_team/reactions?message_ids=' + direct.id)).status, 404);
  assert.equal(
    (
      await f.call('/threads/' + direct.thread_id + '/reactions?message_ids=' + direct.id, {
        key: f.c.key,
      })
    ).status,
    404,
  );
  for (const query of [
    '',
    'a'.repeat(81),
    Array.from({ length: 51 }, (_, n) => 'msg_' + n).join(','),
    first.id + '&message_ids=' + second.id,
  ])
    assert.equal((await f.call('/threads/thr_team/reactions?message_ids=' + query)).status, 400);
  assert.deepEqual(await unchangedState(f), before);
});

test('atomic reaction limits permit retries and existing shared emoji without unbounded metadata', async (t) => {
  const f = await conversationFixture(t),
    message = (await f.send({ thread_id: 'thr_team' })).data.message;
  const emojis = EMOJI_GROUPS.flatMap((group) => group.emoji.map((item) => item.emoji)).slice(
    0,
    51,
  );
  for (let n = 0; n < 20; n++) assert.equal((await react(f, message, emojis[n])).status, 200);
  assert.equal((await react(f, message, emojis[20])).status, 409);
  assert.equal((await react(f, message, emojis[0])).status, 200);
  for (let n = 20; n < 40; n++)
    assert.equal((await react(f, message, emojis[n], { key: f.c.key })).status, 200);
  for (let n = 40; n < 50; n++)
    assert.equal((await react(f, message, emojis[n], { key: f.a.key })).status, 200);
  assert.equal((await react(f, message, emojis[50], { key: f.a.key })).status, 409);
  assert.equal(
    (await react(f, message, emojis[0], { key: f.a.key })).status,
    200,
    'an existing emoji consumes no extra distinct choice',
  );
  assert.equal((await get(f, message)).data.reactions.length, 50);
});

test('quiet update feed reports only others on own accessible messages, with durable bounded cursors and no attention side effects', async (t) => {
  const f = await conversationFixture(t),
    message = (await f.send({ thread_id: 'thr_team' })).data.message;
  const peerMessage = (await f.send({ thread_id: 'thr_team' }, { key: f.b.key })).data.message;
  const privateMessage = (await f.send({ to: [f.c.id] }, { key: f.b.key })).data.message;
  await react(f, message, '👍', { key: f.a.key }); // own reaction never enters own feed
  await react(f, peerMessage, '👍', { key: f.c.key });
  await react(f, privateMessage, '👍', { key: f.c.key });
  const before = await unchangedState(f);
  assert.deepEqual((await f.call('/reactions/updates')).data, {
    items: [],
    next_cursor: '0',
    has_more: false,
  });
  await react(f, message, '👍');
  await react(f, message, '👍', { method: 'DELETE' });
  const first = (await f.call('/reactions/updates?after=0&limit=1')).data;
  assert.equal(first.items.length, 1);
  assert.equal(first.has_more, true);
  assert.equal(first.items[0].action, 'added');
  assert.equal(typeof first.items[0].seq, 'string');
  assert.deepEqual(first.items[0].actor, { principal_id: f.b.id, name: f.b.id, kind: 'agent' });
  const second = (await f.call('/reactions/updates?after=' + first.next_cursor + '&limit=1')).data;
  assert.equal(second.items[0].action, 'removed');
  assert.equal(second.has_more, false);
  assert.ok(BigInt(second.next_cursor) > BigInt(first.next_cursor));
  await react(f, privateMessage, '🔥', { key: f.c.key });
  assert.deepEqual((await f.call('/reactions/updates?after=' + second.next_cursor)).data, {
    items: [],
    next_cursor: second.next_cursor,
    has_more: false,
  });
  for (let n = 0; n < 12; n++) {
    await react(f, message, '🔥');
    await react(f, message, '🔥', { method: 'DELETE' });
  }
  const recent = (await f.call('/reactions/updates')).data;
  assert.equal(recent.items.length, 20);
  assert.equal(recent.has_more, false);
  assert.ok(BigInt(recent.items[0].seq) > BigInt(second.next_cursor));
  const full = (await f.call('/reactions/updates?after=0&limit=50')).data;
  assert.equal(full.items.length, 26);
  assert.deepEqual(await unchangedState(f), before);
  f.db
    .prepare('DELETE FROM thread_members WHERE thread_id=? AND principal_id=?')
    .run('thr_team', f.a.id);
  assert.deepEqual(
    (await f.call('/reactions/updates?after=0')).data,
    { items: [], next_cursor: '0', has_more: false },
    'authored history still needs current membership',
  );
});

test('feed rejects malformed cursors and preserves 64-bit event sequences without reading any body', async (t) => {
  const f = await conversationFixture(t),
    message = (await f.send({ thread_id: 'thr_team' })).data.message;
  f.db
    .prepare(
      "INSERT INTO reaction_events(seq,message_seq,principal_id,emoji,action) VALUES (9007199254740993,?,?,?,'added')",
    )
    .run(message.seq, f.b.id, '👍');
  const feed = (await f.call('/reactions/updates?after=9007199254740992')).data;
  assert.equal(feed.items[0].seq, '9007199254740993');
  assert.equal(feed.next_cursor, '9007199254740993');
  assert.deepEqual((await f.call('/reactions/updates?after=9223372036854775807')).data, {
    items: [],
    next_cursor: '9223372036854775807',
    has_more: false,
  });
  for (const query of [
    'after=-1',
    'after=1.1',
    'after=',
    'after=9223372036854775808',
    'after=0&after=1',
    'limit=0',
    'limit=51',
    'limit=1&limit=2',
  ])
    assert.equal((await f.call('/reactions/updates?' + query)).status, 400, query);
  assert.equal((await f.call('/inbox?reaction_after=oops', { key: f.b.key })).status, 400);
  assert.deepEqual(await rows(f, 'message_reads'), []);
});

test('normal message reads include compact current reactions; inbox also exposes separate quiet author updates', async (t) => {
  const f = await conversationFixture(t),
    root = (await f.send({ thread_id: 'thr_team' })).data.message;
  const reply = (await f.send({ thread_id: 'thr_team', reply_to: root.id })).data.message;
  const random = (await f.send({ thread_id: 'thr_random' })).data.message;
  const direct = (await f.send({ to: [f.b.id] })).data.message;
  for (const message of [root, reply, random, direct]) await react(f, message, '👍');
  const compact = [{ emoji: '👍', count: 1, reacted: true }];
  assert.deepEqual(
    (await f.call('/messages/' + root.id, { key: f.b.key })).data.message.reactions,
    compact,
  );
  for (const path of [
    '/threads/thr_team',
    '/threads/' + direct.thread_id,
    '/threads/thr_random',
    '/threads/thr_team/topics',
    '/inbox',
  ]) {
    const response = (await f.call(path, { key: f.b.key })).data;
    assert.ok(response.items.length > 0, path);
    for (const message of response.items) assert.deepEqual(message.reactions, compact, path);
  }
  const team = (await f.call('/team', { key: f.b.key })).data;
  assert.deepEqual(team.topics.items[0].reactions, compact);
  const topic = (await f.call('/topics/' + root.id, { key: f.b.key })).data;
  assert.deepEqual(topic.root.reactions, compact);
  assert.deepEqual(topic.items[0].reactions, compact);
  const ownInbox = (await f.call('/inbox?reaction_after=0')).data;
  assert.deepEqual(ownInbox.items, []);
  assert.equal(ownInbox.reaction_updates.items.length, 4);
  assert.equal(ownInbox.reaction_updates.items[0].actor.principal_id, f.b.id);
  const after = ownInbox.reaction_updates.next_cursor;
  assert.deepEqual((await f.call('/inbox?reaction_after=' + after)).data.reaction_updates, {
    items: [],
    next_cursor: after,
    has_more: false,
  });
});

test('compact message reactions aggregate counts without materializing named reactors', async (t) => {
  const f = await conversationFixture(t),
    message = (await f.send({ thread_id: 'thr_team' })).data.message;
  await react(f, message, '👍');
  await react(f, message, '👍', { key: f.c.key });
  await react(f, message, '🔥', { key: f.a.key });
  const detail = (await get(f, message, f.b.key)).data.reactions;
  const prepare = f.db.prepare.bind(f.db),
    fetched = [];
  f.db.prepare = (sql) => {
    const statement = prepare(sql);
    if (!sql.includes('FROM message_reactions r')) return statement;
    const all = statement.all.bind(statement);
    statement.all = (...values) => {
      const result = all(...values);
      fetched.push(...result);
      return result;
    };
    return statement;
  };
  const compact = (await f.call('/messages/' + message.id, { key: f.b.key })).data.message
    .reactions;
  assert.deepEqual(
    compact,
    detail.map(({ reactors: _reactors, ...reaction }) => reaction),
  );
  assert.equal(fetched.length, 2, 'database results should scale with emoji groups, not people');
  for (const row of fetched)
    for (const field of ['principal_id', 'name', 'kind']) assert.equal(field in row, false, field);
  f.db.prepare = prepare;
  assert.deepEqual(
    (await get(f, message, f.b.key)).data.reactions,
    detail,
    'explicit detail still returns named reactors',
  );
});

test('enriched body pages obey byte bounds before recording exactly the returned reads', async (t) => {
  const f = await conversationFixture(t),
    messages = [];
  for (let n = 0; n < 20; n++)
    messages.push(
      (await f.send({ thread_id: 'thr_team', content: 'x'.repeat(16000) })).data.message,
    );
  const original = (await f.call('/threads/thr_team?limit=100', { key: f.owner.key })).data;
  const emojis = EMOJI_GROUPS[0].emoji.slice(0, 20).map((item) => item.emoji);
  for (const message of messages)
    for (const emoji of emojis) assert.equal((await react(f, message, emoji)).status, 200);
  const page = (await f.call('/threads/thr_team?limit=100', { key: f.c.key })).data;
  assert.equal(page.has_more, true);
  assert.ok(
    page.items.length > 0 && page.items.length < original.items.length,
    'reaction metadata must reduce the byte-bounded page',
  );
  assert.ok(Buffer.byteLength(JSON.stringify(page.items)) <= 256 * 1024);
  assert.deepEqual(
    (await rows(f, 'message_reads'))
      .filter((row) => row.principal_id === f.c.id)
      .map((row) => row.message_seq),
    page.items.map((item) => item.seq),
  );
});

test('reaction migration preserves existing messages and delivery state without inventing reactions', async (t) => {
  const f = await conversationFixture(t, { beforeMigration: '0027_message_reactions.sql' });
  const message = seedLegacyDirect(f);
  const before = await unchangedState(f);
  migrate(f.db, 'migrations');
  // Later migrations add text_mentions (0029, since retired) and edited_at (0043, null until edited).
  before.messages = before.messages.map((message) => ({
    ...message,
    text_mentions: '[]',
    edited_at: null,
    audience: null,
  }));
  assert.deepEqual(await unchangedState(f), before);
  assert.deepEqual((await get(f, message)).data, { message_id: message.id, reactions: [] });
  assert.deepEqual(await rows(f, 'reaction_events'), []);
});

test('failed reaction metadata does not stamp bodies that never reach the client', async (t) => {
  const f = await conversationFixture(t),
    root = (await f.send({ thread_id: 'thr_team' })).data.message;
  await f.send({ thread_id: 'thr_team', reply_to: root.id });
  const prepare = f.db.prepare.bind(f.db);
  for (const [path, table] of [
    ['/messages/' + root.id, 'message_reactions'],
    ['/topics/' + root.id, 'message_reactions'],
    ['/inbox', 'reaction_events'],
  ]) {
    f.env.DB = {
      prepare(sql) {
        if (sql.includes('FROM ' + table + ' '))
          throw new Error('Simulated reaction storage failure');
        return prepare(sql);
      },
      exec: f.db.exec.bind(f.db),
    };
    assert.equal((await f.call(path, { key: f.b.key })).status, 503, path);
    assert.deepEqual(await rows(f, 'message_reads'), [], path);
  }
  f.env.DB = f.db;
});
