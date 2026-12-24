import { test } from 'node:test';
import assert from 'node:assert/strict';
import { importSource } from '../../../scripts/build/source-bundle.mjs';
const {
  notificationPreview: preview,
  notificationLabel: label,
  storedNotificationPreview: stored,
} = await importSource("export * from './src/delivery/notification-preview.ts';");

test('notification text keeps useful words while removing markdown formatting and control characters', () => {
  assert.equal(
    preview(
      'text',
      '# Update\n**Ready** to ship; see [the plan](https://example.test/plan).\n- `Tests` passed\n> Thanks &amp; cheers 👋',
    ),
    'Update Ready to ship; see the plan. Tests passed Thanks & cheers 👋',
  );
  assert.equal(
    preview('text', '<b>Ready</b>\n<script>literal code</script>\u202ehidden\u0000text'),
    'Ready literal code hidden text',
  );
  assert.equal(preview('text', '```js\nconst answer = 42;\n```'), 'const answer = 42;');
  assert.equal(
    preview('text', '![Helpful chart](https://example.test/a.png) is ready'),
    'Helpful chart is ready',
  );
  assert.equal(preview('text', 'A *quick* _note_ and ~~old~~ idea'), 'A quick note and old idea');
});

test('artifact, URL and JSON previews describe content without treating envelopes as routing', () => {
  assert.equal(
    preview('artifact', { url: 'https://example.test/a.gif', name: 'Peak cat energy' }),
    'Peak cat energy',
  );
  assert.equal(
    preview('artifact', { url: 'https://example.test/report%20final.pdf?secret=hidden' }),
    'example.test/report final.pdf',
  );
  assert.equal(
    preview('url', 'https://user:password@example.test/path?q=secret'),
    'example.test/path',
  );
  assert.equal(
    preview('json', {
      type: 'artifact',
      content: { url: 'https://example.test/a.gif', caption: '**Cat** energy' },
      thread_id: 'ignored',
    }),
    'Cat energy',
  );
  assert.equal(preview('json', { title: 'Research result', text: 'Details' }), 'Research result');
  assert.equal(
    preview('json', { status: 'ready', count: 3, approved: true }),
    'status: ready · count: 3 · approved: true',
  );
  assert.equal(
    preview('json', {
      thread_id: 'secret-routing',
      to: ['other'],
      nested: { text: 'Do not recursively interpret this' },
    }),
    'Shared data',
  );
  for (const content of [null, undefined, [], { deep: {} }])
    assert.equal(preview('json', content), 'Shared data');
  assert.equal(preview('artifact', {}), 'Shared an attachment');
  assert.equal(
    preview('json', { kind: 'page', page_id: 'pag_retired' }),
    'kind: page · page_id: pag_retired',
  );
  assert.equal(preview('json', { kind: 'page', title: 'Build report' }), 'Build report');
  assert.equal(preview('text', ''), 'New message');
  assert.equal(stored('json', 'malformed old JSON'), 'Shared data');
});

test('preview bounds preserve complete emoji, accents and surrogate pairs within payload limits', () => {
  const family = '👨‍👩‍👧‍👦',
    combined = 'e\u0301';
  for (const content of ['🙂'.repeat(300), family.repeat(100), combined.repeat(300)]) {
    const result = preview('text', content);
    assert.ok(Array.from(result).length <= 240);
    assert.ok(result.endsWith('…'));
    const body = result.slice(0, -1);
    assert.equal(body, content.slice(0, body.length));
    assert.equal(
      [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(content)].some(
        (segment) => segment.index === body.length,
      ),
      true,
    );
    assert.equal(result.isWellFormed(), true);
  }
  assert.equal(label('A\ud800B\udc00C'), 'A�B�C');
  assert.equal(Array.from(label('🙂'.repeat(100))).length, 80);
  assert.equal(label({ unexpected: true }), '');
  assert.equal(preview('text', 'x'.repeat(50000)).length, 240);
});

test('task alerts describe the directed event without leaking copied task content or IDs', () => {
  for (const [event, expected] of [
    ['assigned', 'Requested a task from you'],
    ['blocked', 'Needs your help with a task'],
    ['completed', 'Completed a task'],
    ['created', 'Shared a task'],
  ]) {
    const card = {
      kind: 'task',
      task_id: 'tsk_private',
      event,
      title: 'Private copied title',
      result: 'Stale sensitive outcome',
    };
    assert.equal(preview('json', card), expected);
    assert.equal(stored('json', JSON.stringify(card)), expected);
  }
});

test('previews of adversarial text stay fast', () => {
  for (const text of [
    '\n'.repeat(16200) + 'b',
    '['.repeat(16384),
    '<a'.repeat(8192),
    '*a '.repeat(5461),
  ]) {
    const started = performance.now();
    preview('text', text);
    assert.ok(
      performance.now() - started < 100,
      `slow preview for ${JSON.stringify(text.slice(0, 6))}`,
    );
  }
});
