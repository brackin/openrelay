import { test } from 'node:test';
import assert from 'node:assert/strict';
import { importSource } from '../../../scripts/build/source-bundle.mjs';

const { decodeMessage, messagePage } = await importSource("export * from './src/store.ts';");
const row = (seq, extra = {}) => ({
  id: 'message-' + seq,
  seq,
  thread_id: 'thread',
  sender_id: 'sender',
  type: 'text',
  content: JSON.stringify('Context'),
  created_at: '2026-11-18T00:00:00Z',
  ...extra,
});

test('message decoding preserves selected metadata and ACKs without leaking the private retry hash', () => {
  const stored = row(1, {
    type: 'json',
    content: JSON.stringify({ result: ['Ready', '界'] }),
    reply_to: 'parent',
    topic_root_id: 'root',
    mentions: '["recipient"]',
    request_hash: 'private-hash',
    acked_at: null,
    sender_name: 'Muse',
    sender_avatar: null,
    thread_title: 'Team',
    reply_count: 2,
    following: 0,
  });
  const snapshot = structuredClone(stored);
  const decoded = decodeMessage(stored);
  const { request_hash: _hash, ...expected } = stored;
  assert.deepEqual(decoded, {
    ...expected,
    content: { result: ['Ready', '界'] },
    mentions: ['recipient'],
  });
  assert.equal(Object.hasOwn(decoded, 'request_hash'), false);
  assert.deepEqual(stored, snapshot, 'decoding does not mutate a row used for idempotency checks');
});

test('selected history rows keep absent fields absent and omit empty optional references', () => {
  const selected = row(1);
  for (const refs of [
    {},
    { reply_to: null, mentions: null, topic_root_id: null },
    { reply_to: '', mentions: '[]', topic_root_id: '' },
  ]) {
    const decoded = decodeMessage({ ...selected, ...refs });
    assert.deepEqual(decoded, { ...selected, content: 'Context' });
    for (const key of [
      'acked_at',
      'reply_to',
      'topic_root_id',
      'mentions',
      'request_hash',
      'idempotency_key',
    ]) {
      assert.equal(Object.hasOwn(decoded, key), false, key);
    }
  }
});

test('message pages retain input order, selected metadata, count limits and empty cursor spelling', () => {
  const rows = [
    row(3, { sender_name: 'Third' }),
    row(2, { sender_name: 'Second' }),
    row(1, { sender_name: 'First' }),
  ];
  const page = messagePage(rows, '0004', 2);
  assert.deepEqual(
    page.items.map((item) => [item.seq, item.sender_name]),
    [
      [3, 'Third'],
      [2, 'Second'],
    ],
  );
  assert.equal(page.next_cursor, '2');
  assert.equal(page.has_more, true);
  assert.deepEqual(messagePage([], '0000', 100), {
    items: [],
    next_cursor: '0000',
    has_more: false,
  });
  assert.deepEqual(messagePage([], 8, 100), { items: [], next_cursor: '8', has_more: false });
});

test('page byte limits include UTF-8 metadata, array brackets and separators', () => {
  const limit = 256 * 1024;
  const first = row(2, { sender_name: '界'.repeat(20000) });
  const second = row(1, { content: '""' });
  const sizeWithoutContent = Buffer.byteLength(
    JSON.stringify([decodeMessage(first), decodeMessage(second)]),
  );
  second.content = JSON.stringify('x'.repeat(limit - sizeWithoutContent));
  const exact = messagePage([first, second], 3, 100);
  assert.equal(exact.items.length, 2);
  assert.equal(Buffer.byteLength(JSON.stringify(exact.items)), limit);
  assert.equal(exact.has_more, false);
  second.content = JSON.stringify('x'.repeat(limit - sizeWithoutContent + 1));
  const overflow = messagePage([first, second], 3, 100);
  assert.deepEqual(
    overflow.items.map((item) => item.seq),
    [2],
  );
  assert.equal(overflow.next_cursor, '2');
  assert.equal(overflow.has_more, true);
});

test('a single oversized legacy message still advances the page cursor', () => {
  const large = row(7, { content: JSON.stringify('界'.repeat(100000)) });
  const page = messagePage([large, row(8)], 6, 100);
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].content, '界'.repeat(100000));
  assert.equal(page.next_cursor, '7');
  assert.equal(page.has_more, true);
});

test('a byte-limited page stops decoding after its first omitted message', () => {
  const content = JSON.stringify('x'.repeat(160 * 1024));
  const untouched = row(3);
  Object.defineProperty(untouched, 'content', {
    get: () => assert.fail('an item beyond the byte limit was decoded'),
  });
  const page = messagePage([row(1, { content }), row(2, { content }), untouched], 0, 100);
  assert.equal(page.next_cursor, '1');
  assert.equal(page.has_more, true);
});
