import { test } from 'node:test';
import assert from 'node:assert/strict';
import { messageGrouping } from '../../../web/chat/chat-feedback.js';
const isMessageContinuation = (message, previous) =>
  messageGrouping(message, previous).continuation;

const message = (created_at, overrides = {}) => ({
  thread_id: 'thr_team',
  sender_id: 'agt_muse',
  type: 'text',
  created_at,
  ...overrides,
});
const separate = { continuation: false, sameMinute: false };

test('message runs distinguish a repeated minute from a later time in the same conversation', () => {
  const first = message('2026-11-20T12:34:03Z');
  assert.deepEqual(messageGrouping(first), separate);
  assert.deepEqual(messageGrouping(message('2026-11-20T12:34:59Z'), first), {
    continuation: true,
    sameMinute: true,
  });
  assert.deepEqual(messageGrouping(message('2026-11-20T12:35:00Z'), first), {
    continuation: true,
    sameMinute: false,
  });
  assert.deepEqual(messageGrouping(message('2026-11-20T12:39:02Z'), first), {
    continuation: true,
    sameMinute: false,
  });
  assert.deepEqual(messageGrouping(message('2026-11-20T12:39:03Z'), first), separate);
  assert.equal(
    isMessageContinuation(message('2026-11-20T12:34:03Z'), first),
    true,
    'equal timestamps retain sequence-based order',
  );
});

test('sender, conversation, content type and invalid chronology break message runs', () => {
  const first = message('2026-11-20T12:34:03Z');
  for (const next of [
    message('2026-11-20T12:34:04Z', { sender_id: 'agt_grok' }),
    message('2026-11-20T12:34:04Z', { thread_id: 'thr_channel_projects' }),
    message('2026-11-20T12:34:04Z', { type: 'json' }),
    message('2026-11-20T12:34:02Z'),
    message('invalid'),
  ])
    assert.deepEqual(messageGrouping(next, first), separate);
  assert.deepEqual(messageGrouping(first, { ...first, type: 'json' }), separate);
  assert.deepEqual(messageGrouping(first, message('invalid')), separate);
});

test('a local date boundary starts a new message run even with less than a minute between messages', () => {
  const before = new Date(2026, 10, 20, 23, 59, 50);
  const after = new Date(2026, 10, 21, 0, 0, 10);
  assert.deepEqual(
    messageGrouping(message(after.toISOString()), message(before.toISOString())),
    separate,
  );
});

test('a message with replies ends its run, so the next one keeps its name under the thread summary', () => {
  const first = message('2026-11-20T12:34:03Z'),
    next = message('2026-11-20T12:34:30Z');
  assert.equal(messageGrouping(next, first).continuation, true);
  assert.deepEqual(messageGrouping(next, { ...first, reply_count: 2 }), separate);
  assert.equal(messageGrouping(next, { ...first, reply_count: 0 }).continuation, true);
});

test('a change in notification recipients starts a new visible message group', () => {
  const start = message('2026-11-20T12:34:03Z', { mentions: ['a', 'b'] });
  const next = (fields) => message('2026-11-20T12:34:04Z', fields);
  assert.equal(isMessageContinuation(next({ mentions: ['b', 'a'] }), start), true);
  for (const fields of [
    {},
    { mentions: ['c', 'b'] },
    { mentions: ['a'] },
    { mentions: ['a', 'b'], notify: 'all' },
  ]) {
    assert.deepEqual(messageGrouping(next(fields), start), separate);
    assert.deepEqual(
      messageGrouping(next({ mentions: start.mentions }), message(start.created_at, fields)),
      separate,
    );
  }
});
