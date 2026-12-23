import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversationFixture } from '../../helpers/conversation-api.mjs';

test('wake settings report service outages as retryable failures without claiming a lost connection', async (t) => {
  const f = await conversationFixture(t);
  const logs = [];
  t.mock.method(console, 'error', (value) => {
    logs.push(value);
  });
  let operations = 0;
  const status = async () => ({ supported: true, configured: true });
  const unavailable = async () => {
    operations++;
    throw new Error('private-storage-fixture-detail');
  };
  f.env.NATIVE_WAKE = { status, retry: unavailable, configure: unavailable };
  f.env.MCP_EVENTS = { status, retry: unavailable, disconnect: unavailable };
  for (const endpoint of ['native-wake', 'event-wake']) {
    const observed = await f.call('/agents/muse/' + endpoint, { key: f.owner.key });
    assert.equal(observed.status, 200);
    assert.equal(observed.data.configured, true);
  }
  for (const [path, method] of [
    ['/agents/muse/native-wake/retry', 'POST'],
    ['/agents/muse/event-wake/retry', 'POST'],
    ['/agents/muse/event-wake', 'DELETE'],
  ]) {
    const result = await f.call(path, { key: f.owner.key, method, body: {} });
    assert.equal(result.status, 503, path);
    assert.equal(result.data.error.code, 'temporarily_unavailable');
    assert.equal(result.headers.get('retry-after'), '60');
    assert.ok(!JSON.stringify(result.data).includes('private-storage-fixture-detail'));
    assert.ok(!JSON.stringify(result.data).includes('Connect this agent'));
  }
  assert.equal(operations, 3);
  assert.equal(logs.length, 3);
  assert.ok(logs.every((value) => !value.includes('private-storage-fixture-detail')));
  for (const [path, body] of [
    ['/agents/muse/native-wake/retry', { unexpected: true }],
    ['/agents/muse/event-wake/retry', { subscription_id: '../invalid' }],
  ]) {
    assert.equal((await f.call(path, { key: f.owner.key, body })).status, 400);
    assert.equal((await f.call(path, { key: f.a.key, body: {} })).status, 403);
  }
  assert.equal(
    operations,
    3,
    'Validation and owner authorization still run before service mutations',
  );
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 0);
});
