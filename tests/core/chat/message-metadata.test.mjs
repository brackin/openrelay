import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversationFixture } from '../../helpers/conversation-api.mjs';

const pageBytes = 256 * 1024;
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
const reads = async (f) =>
  f.db
    .prepare(
      'SELECT message_seq,read_at FROM message_reads WHERE principal_id=? ORDER BY message_seq',
    )
    .all(f.b.id);

for (const path of ['/threads/thr_team?order=asc&limit=2', '/inbox?limit=2']) {
  test(`${path}: final reaction metadata bound controls the cursor and read receipts`, async (t) => {
    const f = await conversationFixture(t);
    const first = await f.createMessage({ thread_id: 'thr_team', content: 'Which direction?' });
    const second = await f.createMessage({ thread_id: 'thr_team', content: 'x' });
    await f.expectCall(200, `/messages/${first.id}/reactions`, {
      key: f.c.key,
      method: 'PUT',
      body: { emoji: '👍' },
    });

    // Human observation has the same unselected metadata but cannot record an agent read.
    const initial = await f.call(path, { key: f.owner.key });
    assert.equal(initial.status, 200);
    assert.deepEqual(
      initial.data.items.map((item) => item.id),
      [first.id, second.id],
    );
    assert.deepEqual(await reads(f), []);

    // Model an old large body: raw messages fit, but adding the reaction
    // fields puts the combined page one byte over the final response-body budget.
    const padded = 'x'.repeat(pageBytes + 2 - bytes(initial.data.items));
    const enriched = initial.data.items.map((item) =>
      item.id === second.id ? { ...item, content: padded } : item,
    );
    assert.equal(bytes(enriched), pageBytes + 1);
    assert.ok(bytes(enriched.map(({ reactions, ...message }) => message)) < pageBytes);
    f.db
      .prepare('UPDATE messages SET content=? WHERE seq=?')
      .run(JSON.stringify(padded), second.seq);

    const page = await f.call(path, { key: f.b.key });
    assert.equal(page.status, 200);
    assert.deepEqual(page.data.items, enriched.slice(0, 1));
    assert.deepEqual(page.data.items[0].reactions, [{ emoji: '👍', count: 1, reacted: false }]);
    assert.equal(page.data.items[0].request_hash, undefined);
    assert.equal(page.data.next_cursor, String(first.seq));
    assert.equal(page.data.has_more, true);
    assert.ok(bytes(page.data.items) <= pageBytes);
    const firstReads = await reads(f);
    assert.deepEqual(
      firstReads.map((row) => row.message_seq),
      [first.seq],
    );

    const next = await f.call(`${path}&after=${page.data.next_cursor}`, { key: f.b.key });
    assert.equal(next.status, 200);
    assert.deepEqual(next.data.items, enriched.slice(1));
    assert.equal(next.data.next_cursor, String(second.seq));
    assert.equal(next.data.has_more, false);
    assert.ok(bytes(next.data.items) <= pageBytes);
    const allReads = await reads(f);
    assert.deepEqual(
      allReads.map((row) => row.message_seq),
      [first.seq, second.seq],
    );
    assert.deepEqual(
      allReads[0],
      firstReads[0],
      'Fetching another page must not rewrite the first read time',
    );
    assert.equal(
      f.db.prepare('SELECT COUNT(*) AS count FROM deliveries WHERE acked_at IS NOT NULL').get()
        .count,
      0,
    );
    assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM topic_read_state').get().count, 0);
  });
}

for (const source of ['history', 'inbox', 'replies']) {
  test(`compact ${source} includes sender names in the page budget and only records returned bodies`, async (t) => {
    const f = await conversationFixture(t);
    f.db.prepare('UPDATE principals SET name=? WHERE id=?').run('界'.repeat(48), f.a.id);
    const root = await f.createMessage({ thread_id: 'thr_team' });
    const first = await f.createMessage({ reply_to: root.id });
    const second = await f.createMessage({ reply_to: root.id, content: 'x' });
    const path = {
      history: '/threads/thr_team',
      inbox: '/inbox',
      replies: '/topics/' + root.id,
    }[source];
    const page = (after) => f.call(`${path}?after=${after}&compact=1`, { key: f.b.key });
    const initial = await f.call(`${path}?after=${root.seq}&compact=1`, { key: f.owner.key });
    assert.equal(initial.data.items.length, 2);
    const padded = 'x'.repeat(pageBytes + 2 - bytes(initial.data.items));
    f.db
      .prepare('UPDATE messages SET content=? WHERE seq=?')
      .run(JSON.stringify(padded), second.seq);

    const { data } = await page(root.seq);
    assert.ok(bytes(data.items) <= pageBytes);
    assert.equal(data.next_cursor, String(first.seq));
    assert.equal(data.has_more, true);
    assert.deepEqual(
      (await reads(f)).map((row) => row.message_seq),
      source === 'replies' ? [root.seq, first.seq] : [first.seq],
    );
    const next = await page(data.next_cursor);
    assert.deepEqual(
      next.data.items.map((item) => item.id),
      [second.id],
    );
    assert.equal(next.data.has_more, false);
  });
}

test('metadata preserves progress through an oversized legacy first message without reading the next row', async (t) => {
  const f = await conversationFixture(t);
  const first = await f.createMessage({ thread_id: 'thr_team', content: 'Legacy body' });
  const second = await f.createMessage({ thread_id: 'thr_team', content: 'Next body' });
  await f.expectCall(200, `/messages/${first.id}/reactions`, {
    key: f.c.key,
    method: 'PUT',
    body: { emoji: '👍' },
  });
  const oversized = 'x'.repeat(pageBytes + 1);
  f.db
    .prepare('UPDATE messages SET content=? WHERE seq=?')
    .run(JSON.stringify(oversized), first.seq);
  const page = await f.call('/threads/thr_team?limit=2', { key: f.b.key });
  assert.equal(page.status, 200);
  assert.deepEqual(
    page.data.items.map((item) => item.id),
    [first.id],
  );
  assert.equal(page.data.items[0].content, oversized);
  assert.deepEqual(page.data.items[0].reactions, [{ emoji: '👍', count: 1, reacted: false }]);
  assert.ok(bytes(page.data.items) > pageBytes);
  assert.equal(page.data.next_cursor, String(first.seq));
  assert.equal(page.data.has_more, true);
  assert.deepEqual(
    (await reads(f)).map((row) => row.message_seq),
    [first.seq],
  );

  const next = await f.call(`/threads/thr_team?limit=2&after=${page.data.next_cursor}`, {
    key: f.b.key,
  });
  assert.deepEqual(
    next.data.items.map((item) => item.id),
    [second.id],
  );
  assert.equal(next.data.next_cursor, String(second.seq));
  assert.equal(next.data.has_more, false);
});
