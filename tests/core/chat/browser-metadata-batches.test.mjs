import { test } from 'node:test';
import assert from 'node:assert/strict';
import { messageMetadataBatches, rotatingIds } from '../../../web/messages/message-metadata.js';

function row(
  prefix,
  { id, seq, thread = 'alpha', visible = false, hidden = false, attached = true },
) {
  const pane = { getBoundingClientRect: () => ({ top: 0, bottom: 100 }) };
  const message = {
    closest: () => (attached ? pane : null),
    getClientRects: () => (hidden ? [] : [{}]),
    getBoundingClientRect: () => (visible ? { top: 10, bottom: 30 } : { top: 200, bottom: 220 }),
  };
  return {
    dataset: {
      [prefix + 'Message']: id,
      [prefix + 'Thread']: thread,
      [prefix + 'Seq']: String(seq),
    },
    closest: () => message,
  };
}

for (const prefix of ['receipt', 'reactions'])
  test(`${prefix} batches retain visible duplicates and rotate older loaded messages within the cap`, () => {
    const elements = [
      row(prefix, { id: 'm1', seq: 999, visible: true }),
      ...Array.from({ length: 70 }, (_, i) => row(prefix, { id: 'm' + (i + 1), seq: i + 1 })),
      row(prefix, { id: 'm2', seq: 2, visible: true }),
      row(prefix, { id: 'm1', seq: 1, thread: 'beta' }),
      row(prefix, { id: 'hidden', seq: 1000, visible: true, hidden: true }),
      row(prefix, { id: 'detached', seq: 1001, visible: true, attached: false }),
      row(prefix, { id: 'no-thread', seq: 1002, visible: true, thread: '' }),
    ];
    const first = messageMetadataBatches(elements, prefix, 0),
      rotated = messageMetadataBatches(elements, prefix, 20);
    assert.equal(first.length, 2);
    assert.equal(first[0].ids.length, 50);
    // Both renderings contribute visibility; the last sequence governs ordering.
    assert.deepEqual(first[0].ids.slice(0, 4), ['m2', 'm1', 'm70', 'm69']);
    assert.equal(first[0].ids.at(-1), 'm23');
    assert.deepEqual(rotated[0].ids.slice(0, 12), first[0].ids.slice(0, 12));
    assert.equal(rotated[0].ids[12], 'm50');
    assert.equal(rotated[0].ids.at(-1), 'm13');
    assert.deepEqual(rotated[1], { threadId: 'beta', ids: ['m1'] });
    assert.equal(rotated[0].ids.length, new Set(rotated[0].ids).size);
    assert.deepEqual(
      messageMetadataBatches(elements, prefix, 90),
      rotated,
      'rotation wraps independently for each conversation',
    );
  });

test('an empty or hidden conversation produces no metadata request', () => {
  assert.deepEqual(messageMetadataBatches([], 'receipt', 0), []);
  assert.deepEqual(
    messageMetadataBatches([row('receipt', { id: 'hidden', seq: 1, hidden: true })], 'receipt', 20),
    [],
  );
});

test('a rotating page skips duplicates across the wrap and caps priority rows', () => {
  const rows = ['a', 'b', 'c', 'd', 'e'];
  assert.deepEqual(rotatingIds(rows, ['a', 'a', 'e'], { rotation: 3, limit: 4 }), [
    'a',
    'e',
    'd',
    'b',
  ]);
  assert.deepEqual(rotatingIds([], ['root', 'b', 'c'], { rotation: 0, limit: 2 }), ['root', 'b']);
});
