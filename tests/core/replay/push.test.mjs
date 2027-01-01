import { test } from 'node:test';
import assert from 'node:assert/strict';
import { importSource } from '../../../scripts/build/source-bundle.mjs';
import { conversationFixture, origin } from '../../helpers/conversation-api.mjs';
import { subscription } from './delivery.mjs';
import { freezeSqlite, simultaneous } from './simultaneous.mjs';

const { notifyPush } = await importSource(
  "export {notifyPush} from './src/delivery/push-delivery.ts';",
);

test('concurrent first reads of /push/key return the single stored public key', async (t) => {
  const f = await conversationFixture(t);
  freezeSqlite(f.db);
  const headers = { Cookie: await f.session(), Origin: origin };
  const results = await simultaneous(t)(() => f.call('/push/key', { key: null, headers }));
  const keys = f.db.prepare('SELECT public_key FROM push_configuration').all();
  assert.equal(keys.length, 1);
  for (const r of results) assert.deepEqual(r.data, { public_key: keys[0].public_key });
});

test('overlapping push jobs share one send per message and device', async (t) => {
  const f = await conversationFixture(t);
  freezeSqlite(f.db);
  // Commit before subscribing so the HTTP request cannot make an outbound push.
  const messages = await Promise.all(
    ['One', 'Two'].map((content) => f.createMessage({ to: [f.owner.id], content })),
  );
  const headers = { Cookie: await f.session(), Origin: origin };
  const devices = await Promise.all(['a', 'b'].map(subscription));
  for (const body of devices)
    await f.expectCall(201, '/push/subscriptions', { headers, key: null, body });
  const calls = [];
  const job = (message) =>
    notifyPush(f.env, [f.owner.id], {
      thread: message.thread_id,
      origin,
      message,
      send: async (url) => {
        calls.push({ url, id: message.id });
        return new Response(null, { status: 201 });
      },
    });
  await simultaneous(t)(() => Promise.all(messages.map(job)));
  for (const device of devices) {
    const pushes = calls.filter((call) => call.url === device.endpoint);
    assert.deepEqual(pushes.map((p) => p.id).sort(), messages.map((m) => m.id).sort());
  }
  assert.equal(f.db.prepare('SELECT count(*) n FROM browser_message_reads').get().n, 0);
});

test('a channel deleted during a failed push gets no retry or delayed generic alert', async (t) => {
  const f = await conversationFixture(t);
  const created = await f.call('/channels', {
    key: f.owner.key,
    headers: { 'Idempotency-Key': crypto.randomUUID() },
    body: { title: 'Plans', members: [f.a.id] },
  });
  const { thread } = created.data;
  const message = await f.createMessage({ thread_id: thread.id, mentions: [f.owner.id] });
  const headers = { Cookie: await f.session(), Origin: origin };
  await f.expectCall(201, '/push/subscriptions', {
    key: null,
    headers,
    body: await subscription(),
  });
  let attempts = 0;
  const first = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const job = () =>
    notifyPush(f.env, [f.owner.id], {
      thread: thread.id,
      origin,
      message,
      send: async () => {
        attempts++;
        first.resolve();
        await resume.promise;
        return new Response(null, { status: 503 });
      },
    });
  const sending = job();
  try {
    await Promise.race([first.promise, sending]);
    assert.equal(attempts, 1);
    await f.expectCall(200, '/channels/' + thread.id, {
      key: f.owner.key,
      method: 'DELETE',
      body: { title: thread.title, revision: thread.revision, last_message_seq: message.seq },
    });
  } finally {
    resume.resolve();
    await sending;
  }
  await job();
  assert.equal(attempts, 1);
});

test('both callers await the same push retry, leaving a newer registration independent', async (t) => {
  const f = await conversationFixture(t);
  freezeSqlite(f.db);
  const message = await f.createMessage({ to: [f.owner.id] });
  const headers = { Cookie: await f.session(), Origin: origin };
  const subscribe = async () =>
    f.expectCall(201, '/push/subscriptions', { headers, key: null, body: await subscription() });
  await subscribe();
  let attempts = 0;
  const job = () =>
    notifyPush(f.env, [f.owner.id], {
      thread: message.thread_id,
      origin,
      message,
      send: async () => new Response(null, { status: ++attempts === 1 ? 503 : 201 }),
    });
  const results = await simultaneous(t)(async () => {
    await job();
    return attempts;
  });
  assert.deepEqual(results, [2, 2]);
  await subscribe();
  await job();
  assert.equal(attempts, 3);
});
