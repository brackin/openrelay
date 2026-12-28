import { seedProjectChannel } from '../../helpers/project-channel.mjs';
import { test } from 'node:test';
import { StatementSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { conversationFixture, mcpCall } from '../../helpers/conversation-api.mjs';

test('FTS5 search indexes inserts, edits, and deletions, enforces conversation access, and stays read-only', async (t) => {
  const f = await conversationFixture(t);
  const teamMsg = await f.createMessage({
    thread_id: 'thr_team',
    content: 'Deploy the PostgreSQL migration on Friday',
  });
  const privateDm = await f.createMessage(
    { to: [f.b.id], content: 'Secret launch codename: Starlight' },
    f.owner,
  );
  const reply = await f.createMessage({
    thread_id: 'thr_team',
    reply_to: teamMsg.id,
    content: 'Migration checklist is ready for review',
  });

  // Owner sees both Team and DM matches, newest first, with resolved DM title.
  const ownerHits = await f.call('/search?q=Starlight', { key: f.owner.key });
  assert.equal(ownerHits.status, 200);
  assert.equal(ownerHits.data.items.length, 1);
  assert.equal(ownerHits.data.items[0].id, privateDm.id);
  assert.equal(ownerHits.data.items[0].thread_kind, 'direct');
  assert.equal(ownerHits.data.items[0].thread_title, f.b.id);

  // Prefix matching across multiple words finds both the root and its reply, newest first.
  const multi = await f.call('/search?q=migrat', { key: f.owner.key });
  assert.equal(multi.status, 200);
  assert.deepEqual(
    multi.data.items.map((item) => item.id),
    [reply.id, teamMsg.id],
  );
  assert.equal(multi.data.items[0].topic_root_id, teamMsg.id);
  assert.equal(multi.data.items[1].topic_root_id, null);

  // Agent A (not in owner<->B DM) MUST NOT see the private DM, and filtering by its thread_id returns 404.
  const agentAHits = await f.call('/search?q=Starlight', { key: f.a.key });
  assert.equal(agentAHits.status, 200);
  assert.deepEqual(agentAHits.data.items, []);
  const forbiddenThread = await f.call(
    `/search?q=Starlight&thread_id=${encodeURIComponent(privateDm.thread_id)}`,
    { key: f.a.key },
  );
  assert.equal(forbiddenThread.status, 404);

  // Agent B (participant in owner<->B DM) sees the DM and searching records NO read receipts or ACKs.
  const agentBHits = await f.call('/search?q=Starlight', { key: f.b.key });
  assert.equal(agentBHits.status, 200);
  assert.equal(agentBHits.data.items.length, 1);
  assert.equal(agentBHits.data.items[0].thread_title, f.owner.id);
  const reads = f.db
    .prepare('SELECT COUNT(*) AS n FROM message_reads WHERE message_seq=? AND principal_id=?')
    .get(privateDm.seq, f.b.id);
  assert.equal(reads.n, 0, 'search must never record agent read receipts');

  // Editing a message updates the FTS5 index atomically.
  const edited = await f.call(`/messages/${teamMsg.id}`, {
    method: 'PATCH',
    key: f.a.key,
    body: { content: 'Deploy the SQLite FTS5 index on Monday' },
  });
  assert.equal(edited.status, 200);
  assert.deepEqual((await f.call('/search?q=PostgreSQL', { key: f.owner.key })).data.items, []);
  assert.deepEqual(
    (await f.call('/search?q=FTS5', { key: f.owner.key })).data.items.map((item) => item.id),
    [teamMsg.id],
  );

  // Special punctuation, quotes, and FTS5 operators never trigger a SQLite syntax error.
  for (const nasty of ['"unclosed', 'foo-bar OR * NOT (baz)', '??? --- !!!', 'SQLite:FTS5']) {
    const res = await f.call('/search?q=' + encodeURIComponent(nasty), { key: f.owner.key });
    assert.equal(res.status, 200, `Query failed: ${nasty}`);
  }

  // Deleting a custom channel removes its messages from FTS5 via the DELETE trigger.
  const channel = (
    await f.call('/channels', {
      method: 'POST',
      key: f.owner.key,
      headers: { 'Idempotency-Key': 'search-temp-channel' },
      body: { title: 'Temp Channel', members: [f.a.id] },
    })
  ).data.thread;
  const ephemeral = await f.createMessage(
    { thread_id: channel.id, content: 'Ephemeral zephyr message' },
    f.owner,
  );
  assert.equal((await f.call('/search?q=zephyr', { key: f.owner.key })).data.items.length, 1);
  const deleted = await f.call(`/channels/${channel.id}`, {
    method: 'DELETE',
    key: f.owner.key,
    body: { title: 'Temp Channel', last_message_seq: ephemeral.seq },
  });
  assert.equal(deleted.status, 200);
  assert.equal((await f.call('/search?q=zephyr', { key: f.owner.key })).data.items.length, 0);
});

test('DM search shows current peer names to members and the stored title to an observer', async (t) => {
  const f = await conversationFixture(t);
  const { thread_id } = await f.createMessage({ to: [f.b.id], content: 'Solstice' });
  f.db.prepare('UPDATE threads SET title=? WHERE id=?').run('Original title', thread_id);
  f.db.prepare('UPDATE principals SET name=? WHERE id=?').run('New name', f.b.id);
  const title = async ({ key }) =>
    (await f.call('/search?q=Solstice', { key })).data.items[0].thread_title;
  assert.equal(await title(f.owner), 'Original title');
  assert.equal(await title(f.a), 'New name');
  assert.equal(await title(f.b), f.a.id);
});

test('search batches DM rosters for only the visible page and skips them for channels', async (t) => {
  const f = await conversationFixture(t);
  const send = (peer) => f.createMessage({ to: [peer.id], content: 'Solstice' });
  await send(f.c);
  const first = await send(f.b);
  await send(f.owner);
  await send(f.b);
  await f.createMessage({ thread_id: 'thr_team', content: 'Equinox' });
  f.db.prepare('UPDATE principals SET avatar=? WHERE id=?').run('x'.repeat(60000), f.b.id);
  // An invalid profile on the older page must not affect this one.
  f.db.prepare("UPDATE principals SET avatar=x'00' WHERE id=?").run(f.c.id);
  const all = t.mock.method(StatementSync.prototype, 'all');
  const rosterReads = () =>
    all.mock.calls.filter(({ this: stmt }) =>
      stmt.sourceSQL.includes('FROM thread_members tm JOIN principals'),
    );
  await f.expectCall(200, '/search?q=Equinox');
  assert.equal(rosterReads().length, 0);
  const page = await f.call('/search?q=Solstice&limit=3');
  assert.equal(page.status, 200);
  assert.deepEqual(
    page.data.items.map((item) => item.thread_title),
    [f.b.id, f.owner.id, f.b.id],
  );
  const reads = rosterReads();
  assert.equal(reads.length, 1);
  assert.equal(reads[0].result.length, 4, 'each pair loaded once');
  assert.ok(
    reads[0].result.every((member) => !member.avatar),
    'omit avatar payloads',
  );
  await f.expectCall(503, '/search?q=Solstice&before=' + first.seq, f.owner);
  await f.expectCall(200, '/search?q=Solstice', f.b);
});

test('DM search validates the stored title and members even when showing just a peer name', async (t) => {
  const f = await conversationFixture(t);
  const { thread_id } = await f.createMessage({ to: [f.b.id], content: 'Solstice' });
  f.db.prepare("UPDATE principals SET description=x'00' WHERE id=?").run(f.b.id);
  await f.expectCall(503, '/search?q=Solstice');
  f.db.prepare("UPDATE principals SET description='' WHERE id=?").run(f.b.id);
  await f.expectCall(200, '/search?q=Solstice');
  f.db.prepare("UPDATE threads SET title=x'01' WHERE id=?").run(thread_id);
  await f.expectCall(503, '/search?q=Solstice');
});

test('MCP search_messages tool respects agent conversation boundaries', async (t) => {
  const f = await conversationFixture(t);
  await f.send({ thread_id: 'thr_team', content: 'Quarterly architecture roadmap' }, f.a);
  await f.send({ to: [f.owner.id], content: 'Private quarterly budget draft' }, f.b);

  const aResult = await mcpCall(f, f.a.key, 'search_messages', { query: 'quarterly' });
  assert.equal(aResult.isError, undefined);
  assert.equal(aResult.structuredContent.items.length, 1);
  assert.equal(aResult.structuredContent.items[0].thread_id, 'thr_team');

  const bResult = await mcpCall(f, f.b.key, 'search_messages', { query: 'quarterly' });
  assert.equal(bResult.isError, undefined);
  assert.equal(bResult.structuredContent.items.length, 2);
});

test('search finds text around lone underscores and in either Unicode form, and never cuts an emoji', async (t) => {
  const f = await conversationFixture(t);
  await f.send({ thread_id: 'thr_team', content: 'Rename snake_case in the résumé parser' });
  for (const q of ['snake_case', 'snake _ case', 'résumé', 'résumé'.normalize('NFD')])
    assert.equal(
      (await f.call('/search?q=' + encodeURIComponent(q))).data.items.length,
      1,
      `no match for ${q}`,
    );
  assert.deepEqual((await f.call('/search?q=_')).data.items, []);
  await f.send({ thread_id: 'thr_team', content: 'zebra ' + '😀'.repeat(200) });
  await f.send({ thread_id: 'thr_team', content: 'zebras ' + '😀'.repeat(200) });
  for (const { snippet } of (await f.call('/search?q=zebra')).data.items) {
    assert.ok(snippet.isWellFormed());
    assert.doesNotMatch(snippet, /\uFFFD/);
  }
});

test('underscore-separated words match independent prefixes and snippets keep original offsets', async (t) => {
  const f = await conversationFixture(t);
  await f.send({ thread_id: 'thr_team', content: 'Case studies about snakebite' });
  await f.send({ thread_id: 'thr_team', content: 'İ'.repeat(180) + ' zebra' });
  const hits = (await f.call('/search?q=snake_case')).data.items;
  assert.equal(hits.length, 1);
  const result = await mcpCall(f, f.a.key, 'search_messages', { query: 'zebra' });
  assert.match(result.structuredContent.items[0].snippet, /zebra/);
});

test('search matches every word of a long query', async (t) => {
  const f = await conversationFixture(t);
  const words = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima';
  await f.send({ thread_id: 'thr_team', content: words });
  const count = async (q) => (await f.call('/search?q=' + encodeURIComponent(q))).data.items.length;
  assert.equal(await count(words), 1);
  assert.equal(await count(words + ' absent'), 0);
});

test('acknowledge_message handles message_id and message_ids given together', async (t) => {
  const f = await conversationFixture(t);
  const ids = [];
  for (const content of ['One', 'Two'])
    ids.push((await f.createMessage({ to: [f.b.id], content }, f.a)).id);
  const { structuredContent } = await mcpCall(f, f.b.key, 'acknowledge_message', {
    message_ids: [ids[0]],
    message_id: ids[1],
  });
  assert.deepEqual(
    structuredContent.acked.map((item) => item.message_id),
    ids,
  );
  const tasks = await mcpCall(f, f.b.key, 'list_tasks', { after: 0 });
  assert.equal(tasks.isError, undefined, 'a numeric cursor is taken as text');
});

test('long search excerpts show the matching prefix instead of an unrelated substring or the beginning', async (t) => {
  const f = await conversationFixture(t);
  const filler = 'earlier details '.repeat(27);
  await f.send({ thread_id: 'thr_team', content: 'Carton ' + filler + 'article under review' });
  await f.send({ thread_id: 'thr_team', content: filler + 'résumé received' });
  const art = await f.call('/search?q=art');
  assert.match(art.data.items[0].snippet, /article/);
  const resume = await mcpCall(f, f.a.key, 'search_messages', { query: 'resume' });
  assert.match(resume.structuredContent.items[0].snippet, /résumé/);
});

test('search can continue before a match without repeats, conversation leaks or skipped older hits', async (t) => {
  const f = await conversationFixture(t);
  seedProjectChannel(f.db);
  const post = () => f.createMessage({ thread_id: 'thr_team', content: 'Planning checkpoint' });
  const old = await post();
  await f.createMessage({ thread_id: 'thr_channel_projects', content: 'Another planning note' });
  const middle = await post();
  const recent = await post();
  const url = '/search?q=planning&thread_id=thr_team&limit=2';
  const page = await f.call(url);
  assert.deepEqual(
    page.data.items.map((x) => x.id),
    [recent.id, middle.id],
  );
  await post();
  const earlier = await f.call(url + '&before=' + middle.seq);
  assert.deepEqual(
    earlier.data.items.map((x) => x.id),
    [old.id],
  );
  for (const before of [middle.seq, String(middle.seq)]) {
    const hits = await mcpCall(f, f.a.key, 'search_messages', {
      query: 'planning',
      thread_id: 'thr_team',
      before,
    });
    assert.deepEqual(
      hits.structuredContent.items.map((x) => x.id),
      [old.id],
    );
  }
  assert.deepEqual((await f.call(url + '&before=' + old.seq)).data.items, []);
  for (const bad of ['-1', '1.5', '9007199254740992', '2&before=4']) {
    assert.equal((await f.call(url + '&before=' + bad)).status, 400, bad);
  }
});
