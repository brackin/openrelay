import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { AgentEventsService } from '../../../server/sse-hub.mjs';
import { deliveryFixture, nativeServer } from '../../helpers/native-server.mjs';

test('post-commit hints immediately release only addressed waiters without any SSE connection', async (t) => {
  const { app, owner, call } = await deliveryFixture(t, { autoStart: false });
  const a = await call('/agents', owner.access_key, { name: 'Alpha' });
  const b = await call('/agents', owner.access_key, { name: 'Beta' });
  const hub = app.agentEvents;
  const first = hub.wait(a.principal.id, t.signal, 20000);
  const second = hub.wait(a.principal.id, t.signal, 20000);
  const idle = hub.wait(b.principal.id, t.signal, 20000);
  await call(
    '/messages',
    owner.access_key,
    { to: [a.principal.id], type: 'text', content: 'One request' },
    { send: true },
  );
  assert.equal(hub.connectionCount(a.principal.id), 0);
  assert.equal(hub.connectionCount(b.principal.id), 1);
  assert.deepEqual(await Promise.all([first, second]), ['work', 'work']);
  assert.equal(hub.timer, null);
  await app.close();
  assert.equal(await idle, 'closed');
});

test('a broadcast releases the first waiting agent immediately, then yields between bounded batches', async (t) => {
  const hub = new AgentEventsService();
  t.after(() => hub.close());
  const ids = Array.from({ length: 10 }, (_, i) => 'agent-' + i);
  const pending = ids.map((id) => hub.wait(id, t.signal, 20000));
  hub.notify(['offline', ...ids, ...ids]);
  assert.equal(hub.connectionCount(ids[0]), 0);
  assert.equal(hub.waiting, 9);
  await nextTurn();
  assert.equal(hub.waiting, 5);
  await nextTurn();
  assert.equal(hub.waiting, 1);
  assert.deepEqual(
    await Promise.all(pending),
    ids.map(() => 'work'),
  );
  assert.equal(hub.waiting, 0);
  const single = hub.wait('single', t.signal, 20000);
  hub.notify(['offline', 'single']);
  assert.equal(hub.waiting, 0);
  assert.equal(await single, 'work');
});

test('deferred hints belong only to the original waits across abort, ACK, another send and shutdown', async (t) => {
  const hub = new AgentEventsService();
  t.after(() => hub.close());
  const abort = new AbortController();
  const first = hub.wait('first', t.signal, 20000);
  const interrupted = hub.wait('abort', abort.signal, 20000);
  const settled = hub.wait('ack', t.signal, 20000);
  const current = hub.wait('second', t.signal, 20000);
  hub.notify(['first', 'abort', 'ack', 'second']);
  abort.abort();
  hub.notifyWaiters('ack');
  hub.notify(['second']);
  assert.deepEqual(await Promise.all([first, interrupted, settled, current]), [
    'work',
    'closed',
    'work',
    'work',
  ]);
  const next = hub.wait('abort', t.signal, 20000);
  const rearmed = hub.wait('ack', t.signal, 20000);
  await nextTurn();
  assert.equal(hub.waiting, 2);
  hub.notify(['abort', 'ack']);
  await hub.close();
  assert.equal(await next, 'work');
  assert.equal(await rearmed, 'closed');
  assert.equal(hub.waiting, 0);
});

test('a broadcast can finish before a later pickup, which still rechecks its key', async (t) => {
  const { app, owner, call } = await deliveryFixture(t, { autoStart: false });
  const agents = [];
  for (const name of ['One', 'Two']) {
    const { principal, token } = await call('/agents', owner.access_key, { name });
    agents.push({ id: principal.id, token: token.token });
  }
  // Explicit mentions are routed in ID order.
  const [first, second] = agents.sort((a, b) => (a.id < b.id ? -1 : 1));
  const ready = Promise.withResolvers();
  const hub = app.agentEvents;
  const wait = hub.wait.bind(hub);
  t.mock.method(hub, 'wait', (...args) => {
    const pending = wait(...args);
    if (hub.waiting === 2) ready.resolve();
    return pending;
  });
  const pick = (agent) =>
    call('/receiver/next', agent.token, {
      holder: crypto.randomUUID(),
      attempt: crypto.randomUUID(),
      wait_ms: 20000,
    });
  const results = Promise.allSettled([pick(first), pick(second)]);
  await Promise.race([ready.promise, results]);
  assert.equal(hub.waiting, 2);
  let waiting;
  app.server.once('request', (_req, res) =>
    res.once('finish', () => {
      waiting = hub.waiting;
      app.database
        .prepare('UPDATE tokens SET revoked_at=? WHERE principal_id=?')
        .run(new Date().toISOString(), second.id);
    }),
  );
  const { message } = await call(
    '/messages',
    owner.access_key,
    {
      thread_id: 'thr_team',
      type: 'text',
      content: 'Question',
      mentions: [first.id, second.id],
    },
    { send: true },
  );
  const [claimed, rejected] = await results;
  assert.equal(waiting, 1);
  assert.equal(claimed.value.message.id, message.id);
  assert.equal(rejected.reason.status, 401);
  assert.equal(app.database.prepare('SELECT COUNT(*) n FROM delivery_turns').get().n, 1);
  assert.equal(app.database.prepare('SELECT COUNT(*) n FROM message_reads').get().n, 1);
});

test('single and batch acknowledgments wake the waiting agent without another SSE hint', async (t) => {
  const { app, owner, call } = await deliveryFixture(t, { autoStart: false });
  const a = await call('/agents', owner.access_key, { name: 'Alpha' });
  const hub = app.agentEvents;
  const messages = [];
  for (const content of ['First', 'Second']) {
    const { message } = await call(
      '/messages',
      owner.access_key,
      { to: [a.principal.id], type: 'text', content },
      { send: true },
    );
    messages.push(message.id);
  }
  const notifications = [];
  for (const queue of [app.wake, app.events]) {
    t.mock.method(queue, 'onSettlement', (id) => {
      notifications.push([queue === app.wake ? 'native' : 'mcp', id, app.database.isTransaction]);
    });
  }
  const stream = await hub.connect(a.principal.id, 'fixture', () => true);
  const other = hub.wait('other', t.signal, 20000);
  for (const [path, body] of [
    ['/messages/' + messages[0] + '/ack', {}],
    ['/inbox/ack', { message_ids: [messages[1]] }],
  ]) {
    const waiting = hub.wait(a.principal.id, t.signal, 20000);
    await call(path, a.token.token, body);
    assert.equal(hub.connectionCount(a.principal.id), 1);
    assert.equal(hub.connectionCount('other'), 1);
    assert.equal(hub.timer, null);
    assert.equal(await waiting, 'work');
    assert.deepEqual(notifications.splice(0), [
      ['native', a.principal.id, false],
      ['mcp', a.principal.id, false],
    ]);
  }
  await stream.body.cancel();
  await app.close();
  assert.equal(await other, 'closed');
});

test('an idle timeout leaves durable presence and browser events untouched', async (t) => {
  const { app, owner, call } = await deliveryFixture(t, { autoStart: false });
  const a = await call('/agents', owner.access_key, { name: 'Alpha' });
  const invalidated = t.mock.method(app.browsers, 'invalidate');
  const idle = () =>
    call('/receiver/next', a.token.token, {
      holder: crypto.randomUUID(),
      attempt: crypto.randomUUID(),
      wait_ms: 1,
    });
  // The first signed-in request after adding an agent enrolls it in Team.
  assert.deepEqual(await idle(), { state: 'idle' });
  assert.equal(invalidated.mock.callCount(), 1);
  const writes = app.database.prepare('SELECT total_changes() AS count');
  const before = writes.get().count;
  assert.deepEqual(await idle(), { state: 'idle' });
  assert.equal(app.agentEvents.connectionCount(a.principal.id), 0);
  assert.equal(writes.get().count, before);
  assert.equal(invalidated.mock.callCount(), 1);
});

test('native pickups and SSE share limits and clean up on every exit path', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const hub = new AgentEventsService({ maxConnections: 3, maxPerPrincipal: 2 });
  t.after(() => hub.close());
  const controller = new AbortController();
  const { signal } = controller;
  const wait = (id, ms = 20000) => hub.wait(id, signal, ms);
  const stream = await hub.connect('a', 'fixture', () => true);
  assert.equal(await wait('a', 0), 'timeout');
  const first = wait('a');
  assert.equal(hub.connectionCount('a'), 2);
  assert.equal(await wait('a'), 'busy');
  const other = wait('b', 999999);
  assert.equal((await hub.connect('c', 'other', () => true)).status, 429);
  assert.equal(await wait('c'), 'busy');
  assert.equal(getEventListeners(signal, 'abort').length, 2);
  hub.notify(['a', 'a']);
  assert.equal(await first, 'work');
  assert.equal(getEventListeners(signal, 'abort').length, 1);
  assert.equal(hub.connectionCount('a'), 1);
  await stream.body.cancel();
  t.mock.timers.tick(20000);
  assert.equal(await other, 'timeout');
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  assert.equal(hub.connectionCount('b'), 0);
  const last = wait('b');
  controller.abort();
  assert.equal(await last, 'closed');
  assert.equal(await wait('a'), 'closed');
  assert.equal(hub.connectionCount('b'), 0);
  const active = hub.wait('a', t.signal, 20000);
  await hub.close();
  assert.equal(await active, 'closed');
  assert.equal(hub.connectionCount('a'), 0);
  assert.equal(await hub.wait('a', t.signal, 20000), 'closed');
});

for (const outcome of ['disconnect', 'shutdown', 'other write', 'pickup', 'settlement']) {
  test('native wait over HTTP releases the request on ' + outcome, { timeout: 5000 }, async (t) => {
    const entered = Promise.withResolvers();
    const done = Promise.withResolvers();
    const { app, url } = await nativeServer(t, {
      autoStart: false,
      handler: {
        async fetch(req, env) {
          const pending = env.RECEIVER_WAIT.wait('agent', req.signal, 20000);
          entered.resolve();
          const result = await pending;
          if (outcome === 'pickup') env.onMessageRead();
          if (outcome === 'settlement')
            env.DB.exec('UPDATE working_revision SET revision=revision+1');
          done.resolve({ result, aborted: req.signal.aborted });
          return Response.json({ result });
        },
      },
    });
    const abort = new AbortController();
    const invalidated = t.mock.method(app.browsers, 'invalidate');
    const req = fetch(url + '/api/v1/receiver/next/?fixture=1', {
      method: 'POST',
      body: '{}',
      signal: abort.signal,
    });
    await entered.promise;
    assert.equal(app.agentEvents.connectionCount('agent'), 1);
    const closing = outcome === 'shutdown' ? app.close() : null;
    if (outcome === 'disconnect') {
      const rejected = assert.rejects(req, { name: 'AbortError' });
      abort.abort();
      await rejected;
    } else {
      if (outcome === 'other write') {
        app.database.exec('UPDATE working_revision SET revision=revision+1');
      }
      if (!closing) app.agentEvents.notify(['agent']);
      assert.deepEqual(await (await req).json(), { result: closing ? 'closed' : 'work' });
    }
    assert.deepEqual(await done.promise, {
      result: closing || outcome === 'disconnect' ? 'closed' : 'work',
      aborted: outcome === 'disconnect',
    });
    await closing;
    assert.equal(app.agentEvents.connectionCount('agent'), 0);
    assert.equal(
      invalidated.mock.callCount(),
      Number(outcome === 'pickup' || outcome === 'settlement'),
    );
  });
}
