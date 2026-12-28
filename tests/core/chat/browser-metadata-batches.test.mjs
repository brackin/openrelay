import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createMetadataBatcher,
  messageMetadataBatches,
  rotatingIds,
} from '../../../web/messages/message-metadata.js';

function row(
  prefix,
  { id, seq, thread = 'alpha', visible = false, hidden = false, attached = true, pane },
) {
  pane ??= { getBoundingClientRect: () => ({ top: 0, bottom: 100 }) };
  const bounds = visible ? { top: 10, bottom: 30 } : { top: 200, bottom: 220 };
  const message = {
    closest: () => (attached ? pane : null),
    getClientRects: () => (hidden ? [] : [bounds]),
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

test('a metadata refresh measures each pane once and picks up its next position', () => {
  let reads = 0,
    height = 100;
  const pane = {
    getBoundingClientRect: () => {
      reads++;
      return { top: 0, bottom: height };
    },
  };
  const elements = Array.from({ length: 70 }, (_, seq) =>
    row('receipt', { id: 'm' + seq, seq, pane, visible: seq === 0 }),
  );
  assert.equal(messageMetadataBatches(elements, 'receipt', 0)[0].ids[0], 'm0');
  height = 300;
  assert.equal(messageMetadataBatches(elements, 'receipt', 0)[0].ids[0], 'm69');
  assert.equal(reads, 2);
});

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

test('a cached receipt omitted from a read update is fetched when rotation brings it back', async (t) => {
  globalThis.document = { hidden: false };
  t.after(() => {
    delete globalThis.document;
  });
  const rows = Array.from({ length: 70 }, (_, i) =>
    row('receipt', { id: 'm' + (i + 1), seq: i + 1 }),
  );
  const requests = [];
  let read = false;
  const batcher = createMetadataBatcher({
    kind: 'receipts',
    prefix: 'receipt',
    rows: () => rows,
    api: async (path) => {
      const ids = new URL(path, 'http://fixture.test').searchParams.get('message_ids').split(',');
      requests.push(ids);
      return {
        items: ids.map((message_id) => ({ message_id, read: message_id === 'm60' && read })),
      };
    },
    merge: (item) => item,
    paint() {},
  });
  await batcher.refresh({ revision: 'before' });
  assert.equal(batcher.cache.get('m60').read, false);
  read = true;
  const options = { revision: 'after', canReuse: () => true };
  await batcher.refresh(options);
  assert.equal(requests[1].length, 50);
  assert.ok(!requests[1].includes('m60'));
  await batcher.refresh(options);
  const rotated = messageMetadataBatches(rows, 'receipt', 40)[0].ids;
  assert.deepEqual(
    requests[2],
    rotated.filter((id) => !requests[1].includes(id)),
  );
  assert.equal(batcher.cache.get('m60').read, true);

  // A page entirely covered by the last read needs no empty request. Neither
  // hiding it nor navigating away may leave it marked current on return.
  rows.splice(0, 60);
  await batcher.refresh(options);
  assert.equal(requests.length, 3);
  document.hidden = true;
  await batcher.refresh(options);
  document.hidden = false;
  await batcher.refresh(options);
  assert.equal(requests[3].length, 10);
  batcher.reset();
  await batcher.refresh(options);
  assert.deepEqual(requests[4], requests[3]);
});
