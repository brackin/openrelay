import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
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
