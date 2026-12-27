import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expectStatus } from '../../helpers/http.mjs';
import { conversationFixture, mcpCall } from '../../helpers/conversation-api.mjs';
import { capturePlans } from '../../helpers/query-plans.mjs';

async function group(f, title, actor = f.a, member = f.b) {
  const response = await f.call('/threads', {
    key: actor.key,
    body: { title, members: [member.id] },
  });
  assert.equal(response.status, 201);
  return response.data.thread;
}
async function list(f, query = '', key = f.a.key) {
  const response = await f.call('/threads?sort=activity&order=desc' + query, { key });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  return response.data;
}

test('activity discovery brings an older DM with a new message into the bounded first page', async (t) => {
  const f = await conversationFixture(t);
  const first = await f.createMessage({ to: [f.b.id], content: 'Old conversation' });
  for (let n = 0; n < 32; n++) {
    const created = await group(f, 'Newer ' + n);
    await expectStatus(201, f.send({ thread_id: created.id, content: 'Newer conversation ' + n }));
  }
  assert.equal(
    (await list(f, '&limit=30')).items.some((item) => item.id === first.thread_id),
    false,
  );
  const newest = await f.createMessage(
    { thread_id: first.thread_id, content: 'Back to this conversation' },
    { key: f.b.key },
  );
  const page = await list(f, '&limit=30');
  assert.equal(page.items[0].id, first.thread_id);
  assert.equal(page.items[0].last_message_seq, newest.seq);
  assert.equal(page.items[0].last_message.content, 'Back to this conversation');
  assert.equal(page.items.length, 30);
  assert.equal(page.has_more, true);
  const legacy = (await f.call('/threads?order=desc&limit=30')).data;
  assert.equal(
    legacy.items.some((item) => item.id === first.thread_id),
    false,
    'default discovery retains creation order',
  );
  assert.match(legacy.next_cursor, /^\d+$/);
});

test('activity pagination has deterministic empty-conversation ties and supports either direction', async (t) => {
  const f = await conversationFixture(t),
    created = [];
  for (let n = 0; n < 9; n++) created.push(await group(f, 'Empty ' + n));
  await f.send({ thread_id: created[0].id, content: 'First active' });
  await f.send({ thread_id: created[4].id, content: 'Most active' });
  const expected = [
    created[4].id,
    created[0].id,
    ...created
      .slice()
      .reverse()
      .filter((item) => ![created[0].id, created[4].id].includes(item.id))
      .map((item) => item.id),
    'thr_random',
    'thr_team',
  ];
  for (const order of ['desc', 'asc']) {
    const found = [];
    let after = '0',
      more = true;
    while (more) {
      const response = await f.call(
        `/threads?sort=activity&order=${order}&after=${encodeURIComponent(after)}&limit=3`,
      );
      assert.equal(response.status, 200, JSON.stringify(response.data));
      const page = response.data;
      found.push(...page.items.map((item) => item.id));
      assert.match(page.next_cursor, /^activity:\d+:\d+:\d+:\d+$/);
      assert.notEqual(page.next_cursor, after);
      after = page.next_cursor;
      more = page.has_more;
    }
    assert.deepEqual(found, order === 'desc' ? expected : expected.slice().reverse());
    const exhausted = await f.call(
      `/threads?sort=activity&order=${order}&after=${encodeURIComponent(after)}`,
    );
    assert.deepEqual(exhausted.data.items, []);
    assert.equal(exhausted.data.next_cursor, after);
    assert.equal(exhausted.data.has_more, false);
  }
});

test('activity cursors validate their sort and preserve exact large row IDs', async (t) => {
  const f = await conversationFixture(t);
  await f.call('/threads');
  await f.db.exec(
    "INSERT INTO threads(rowid,id,title,created_by,kind) VALUES (9007199254740993,'large_row','Large row','muse','group'); INSERT INTO thread_members(thread_id,principal_id) VALUES ('large_row','muse');",
  );
  const page = await list(f, '&limit=1');
  assert.equal(page.next_cursor, 'activity:0:9007199254740993:0:9007199254740993');
  assert.equal(page.items[0].id, 'large_row');
  assert.deepEqual(
    (await list(f, '&after=' + page.next_cursor)).items.map((item) => item.id),
    ['thr_random', 'thr_team'],
  );
  for (const after of [
    '1',
    'activity:1',
    'activity:1:0',
    'activity:01:2',
    'activity:-1:2',
    'activity:0:1.5',
    'activity:9223372036854775808:1',
    'activity:0:9223372036854775808',
    'activity:0:1&after=0',
  ]) {
    const response = await f.call('/threads?sort=activity&after=' + after);
    assert.equal(response.status, 400, after);
    assert.equal(response.data.error.code, 'invalid_cursor');
  }
  for (const query of [
    'sort=unknown',
    'sort=activity&sort=created',
    'sort=activity&order=no',
    'sort=activity&order=desc&order=asc',
    'sort=activity&limit=0',
    'sort=activity&limit=101',
    'sort=activity&limit=no',
    'after=activity:0:1',
  ])
    assert.equal((await f.call('/threads?' + query)).status, 400, query);
});

test('activity discovery filters access before pagination and has no read or ACK side effects', async (t) => {
  const f = await conversationFixture(t);
  const visible = await group(f, 'Visible');
  await f.send({ thread_id: visible.id, content: 'Visible message' }, { key: f.b.key });
  const hidden = await group(f, 'Private', f.owner, f.c);
  await f.send({ thread_id: hidden.id, content: 'Private newest message' }, { key: f.c.key });
  const deliveries = f.db
    .prepare('SELECT * FROM deliveries ORDER BY message_seq,recipient_id')
    .all();
  const page = await list(f, '&limit=1');
  assert.equal(page.items[0].id, visible.id, 'newer private rows do not consume the page');
  assert.equal(page.has_more, true);
  assert.equal(
    (await list(f, '&limit=1', f.owner.key)).items[0].id,
    hidden.id,
    'existing human observation remains available',
  );
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM message_reads').get().n, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM browser_message_reads').get().n, 0);
  assert.deepEqual(
    f.db.prepare('SELECT * FROM deliveries ORDER BY message_seq,recipient_id').all(),
    deliveries,
  );
});

test('every activity page matches the visible summaries, including empty ties and DMs', async (t) => {
  const f = await conversationFixture(t);
  for (let i = 0; i < 11; i++) {
    const thread =
      i % 3 ? await group(f, 'Group ' + i) : await group(f, 'Hidden ' + i, f.owner, f.c);
    if (i % 2) await expectStatus(201, f.send({ thread_id: thread.id }, i % 3 ? f.a : f.c));
  }
  await expectStatus(201, f.send({ to: [f.b.id] }));
  await expectStatus(201, f.send({ thread_id: 'thr_team' }));
  await expectStatus(201, f.send({ thread_id: 'thr_team' }, f.b));
  for (const who of [f.a, f.owner]) {
    const created = await f.call('/threads?sort=created&limit=100', who);
    assert.equal(created.status, 200);
    assert.equal(created.data.has_more, false);
    const ordered = created.data.items
      .sort((a, b) => (a.last_message_seq ?? 0) - (b.last_message_seq ?? 0) || a.cursor - b.cursor)
      .map((row) => ({
        ...row,
        cursor:
          'activity:' +
          (row.last_message_seq ?? 0) +
          ':' +
          row.cursor +
          ':' +
          f.db.prepare('SELECT MAX(seq) s FROM messages').get().s +
          ':' +
          f.db.prepare('SELECT MAX(rowid) r FROM threads').get().r,
      }));
    for (const order of ['asc', 'desc']) {
      const expected = order === 'asc' ? ordered : ordered.slice().reverse();
      let after = '0';
      // Include the exhausted page to verify its unchanged cursor.
      for (let offset = 0; offset < expected.length + 3; offset += 3) {
        const page = await f.call(
          `/threads?sort=activity&order=${order}&limit=3&after=${after}`,
          who,
        );
        assert.equal(page.status, 200);
        const items = expected.slice(offset, offset + 3);
        after = items.at(-1)?.cursor ?? after;
        assert.deepEqual(page.data, {
          items,
          next_cursor: after,
          has_more: offset + 3 < expected.length,
        });
      }
    }
  }
});

test('activity summaries use row lookups for the selected page only', async (t) => {
  const f = await conversationFixture(t);
  const plans = capturePlans(
    f.db,
    (sql) => sql.includes('AS participants'),
    (rows) => rows,
  );
  for (const who of [f.a, f.owner]) {
    const first = await list(f, '&limit=1', who.key);
    await list(f, '&limit=1&after=' + first.next_cursor, who.key);
  }
  assert.equal(plans.length, 4);
  for (const plan of plans) {
    assert.ok(
      plan.some(
        ({ parent, detail }) => parent === 0 && /SEARCH t USING INTEGER PRIMARY KEY/.test(detail),
      ),
    );
    assert.ok(plan.some(({ parent, detail }) => parent === 0 && /LIST SUBQUERY/.test(detail)));
  }
});

test('deeply nested content is refused on send and never breaks a conversation list', async (t) => {
  const f = await conversationFixture(t);
  const nested = (levels) => JSON.parse('['.repeat(levels) + ']'.repeat(levels));
  const send = (type, content) => f.send({ thread_id: 'thr_team', type, content });
  assert.equal((await send('json', nested(100))).status, 201);
  for (const [type, content] of [
    ['json', nested(101)],
    ['json', nested(3000)],
    ['artifact', { url: 'https://files.example.test/a', data: nested(1100) }],
  ]) {
    const refused = await send(type, content);
    assert.equal(refused.status, 400);
    assert.equal(refused.data.error.code, 'invalid_content');
  }
  // A message stored before the limit existed still lists.
  f.db
    .prepare('UPDATE messages SET content=? WHERE seq=(SELECT MAX(seq) FROM messages)')
    .run(JSON.stringify(nested(1100)));
  const listed = await f.call('/threads');
  assert.equal(listed.status, 200);
  assert.deepEqual(
    listed.data.items.find(({ id }) => id === 'thr_team').last_message.content,
    nested(1100),
  );
});

test('MCP and brief HTTP listings keep visibility, DM titles and page cursors in both orders', async (t) => {
  const f = await conversationFixture(t);
  const dm = await f.createMessage({ to: [f.b.id] });
  const hidden = await f.createMessage({ to: [f.c.id] });
  const empty = await group(f, 'No messages');
  const access = { key: f.b.key };
  for (const sort of ['created', 'activity'])
    for (const order of ['asc', 'desc']) {
      const seen = [];
      let after = '0';
      for (let n = 0; n < 8; n++) {
        const path = '/threads?sort=' + sort + '&order=' + order + '&after=' + after + '&limit=2';
        const full = (await f.call(path, access)).data;
        const brief = (await f.call(path + '&compact=1', access)).data;
        const remote = await mcpCall(f, f.b.key, 'list_threads', { sort, order, after, limit: 2 });
        assert.deepEqual(remote.structuredContent, brief);
        assert.deepEqual(brief, {
          ...full,
          items: full.items.map(
            ({ id, title, kind, message_count, last_message_seq, participants }) => ({
              id,
              title,
              kind,
              message_count,
              last_message_seq,
              members: participants.map(({ id, name, kind }) => ({ id, name, kind })),
            }),
          ),
        });
        seen.push(...brief.items);
        if (!brief.has_more) break;
        assert.notEqual(brief.next_cursor, after);
        after = brief.next_cursor;
      }
      assert.equal(seen.find((row) => row.id === dm.thread_id).title, f.a.id);
      assert.ok(!seen.some((row) => row.id === hidden.thread_id));
      assert.ok(seen.some((row) => row.id === empty.id));
      assert.equal(new Set(seen.map((row) => row.id)).size, seen.length);
    }
  await f.expectCall(400, '/threads?compact=1&compact=0');
  const mismatch = await mcpCall(f, f.b.key, 'list_threads', { sort: 'activity', after: '12' });
  assert.equal(mismatch.isError, true);
  assert.equal(mismatch.structuredContent.error.code, 'invalid_cursor');
  assert.equal(f.db.prepare('SELECT count(*) n FROM message_reads').get().n, 0);
  assert.equal(
    f.db.prepare('SELECT count(*) n FROM deliveries WHERE acked_at IS NOT NULL').get().n,
    0,
  );
});

test('a chat moving ahead of an activity cursor is still listed once on the next page', async (t) => {
  const f = await conversationFixture(t);
  const quiet = await group(f, 'Quiet');
  await f.createMessage({ thread_id: quiet.id });
  await f.createMessage({ thread_id: 'thr_team' });
  const page = await list(f, '&limit=1');
  assert.equal(page.items[0].id, 'thr_team');
  await f.createMessage({ thread_id: quiet.id });
  const rest = await list(f, '&after=' + page.next_cursor);
  assert.equal(rest.items.filter((item) => item.id === quiet.id).length, 1);
  assert.ok(!rest.items.some((item) => item.id === 'thr_team'));
});
