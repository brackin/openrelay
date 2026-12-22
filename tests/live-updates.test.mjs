import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveUpdates } from '../public/live-updates.js';

function fixture(options = {}) {
  let time = 0,
    serial = 0;
  const timers = new Map(),
    listeners = new Map(),
    streams = [],
    changes = [],
    states = [],
    unauthorized = [];
  const listen = (type, callback) => {
    const items = listeners.get(type) || [];
    items.push(callback);
    listeners.set(type, items);
  };
  class EventSource {
    constructor(url) {
      this.url = url;
      this.closed = false;
      this.handlers = new Map();
      streams.push(this);
    }
    addEventListener(type, callback) {
      this.handlers.set(type, callback);
    }
    close() {
      this.closed = true;
    }
    emit(type) {
      this.handlers.get(type)?.({ data: '{}' });
    }
  }
  const environment = {
    EventSource,
    document: { hidden: false, addEventListener: listen },
    navigator: { onLine: true },
    addEventListener: listen,
    Date: { now: () => time },
    Math: { random: () => 0 },
    setTimeout(callback, delay) {
      const id = ++serial;
      timers.set(id, { at: time + delay, callback });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  };
  const controller = createLiveUpdates({
    environment,
    onChange: (value) => changes.push(value),
    onStatus: (value) => states.push(value),
    onUnauthorized: (error) => unauthorized.push(error),
    ...options,
  });
  function advance(milliseconds) {
    const end = time + milliseconds;
    for (;;) {
      const next = [...timers]
        .filter(([, item]) => item.at <= end)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next) break;
      timers.delete(next[0]);
      time = next[1].at;
      next[1].callback();
    }
    time = end;
  }
  function dispatch(type) {
    for (const listener of listeners.get(type) || []) listener();
  }
  return {
    controller,
    environment,
    streams,
    timers,
    changes,
    states,
    unauthorized,
    advance,
    dispatch,
  };
}

test('only authenticated ready makes the stream healthy and the URL carries no access key', () => {
  const f = fixture();
  assert.equal(f.controller.status().state, 'stopped');
  f.controller.start('own_fixture');
  const stream = f.streams[0];
  assert.equal(stream.url, '/api/v1/browser/events?expected_principal_id=own_fixture');
  assert.equal(f.controller.status().healthy, false);
  stream.emit('open');
  stream.emit('change');
  f.advance(100);
  assert.deepEqual(f.changes, []);
  stream.emit('ready');
  assert.equal(f.controller.status().healthy, true);
  // Changes wait out an 8 ms batching window.
  f.advance(7);
  assert.equal(f.changes.length, 0);
  f.advance(1);
  assert.deepEqual(f.changes, [{ reason: 'ready' }]);
  assert.throws(() => f.controller.start('secret?access_key=private'), /principal ID/);
  assert.equal(f.streams.length, 1);
});

test('burst invalidations share a bounded batch without waiting for activity to stop', () => {
  const f = fixture();
  f.controller.start('own_fixture');
  const stream = f.streams[0];
  stream.emit('ready');
  f.advance(8);
  stream.emit('change');
  f.advance(3);
  stream.emit('change');
  f.advance(3);
  stream.emit('change');
  f.advance(1);
  assert.deepEqual(f.changes, [{ reason: 'ready' }], 'the burst is still pending');
  f.advance(1);
  assert.deepEqual(f.changes, [{ reason: 'ready' }, { reason: 'change' }]);
  stream.emit('change');
  f.advance(8);
  assert.equal(f.changes.length, 3);
});

test('heartbeat sustains liveness without scheduling any duplicate polling or UI invalidation', () => {
  const f = fixture();
  f.controller.start('own_fixture');
  const stream = f.streams[0];
  stream.emit('ready');
  f.advance(80);
  const transitions = f.states.length;
  for (let index = 0; index < 4; index++) {
    f.advance(20000);
    stream.emit('heartbeat');
  }
  assert.equal(f.controller.status().healthy, true);
  assert.equal(f.changes.length, 1);
  assert.equal(
    f.states.length,
    transitions,
    'heartbeats do not reset the screen’s reconciliation timer',
  );
  assert.equal(f.streams.length, 1);
  assert.equal(f.controller.status().lastEventAt, 80080);
});

test('stalled handshakes and silent connections close before bounded reconnect', () => {
  const f = fixture();
  f.controller.start('own_fixture');
  f.advance(10000);
  assert.equal(f.streams[0].closed, true);
  assert.equal(f.controller.status().state, 'unavailable');
  f.advance(999);
  assert.equal(f.streams.length, 1);
  f.advance(1);
  assert.equal(f.streams.length, 2);
  f.streams[1].emit('ready');
  f.advance(45000);
  assert.equal(f.streams[1].closed, true);
  assert.equal(f.controller.status().healthy, false);
  f.advance(1999);
  assert.equal(f.streams.length, 2);
  f.advance(1);
  assert.equal(f.streams.length, 3);
});

test('reconnect backoff is bounded and a stable heartbeat resets repeated failure delay', () => {
  const f = fixture();
  f.controller.start('own_fixture');
  for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
    const stream = f.streams.at(-1),
      count = f.streams.length;
    stream.emit('error');
    assert.equal(stream.closed, true);
    f.advance(delay - 1);
    assert.equal(f.streams.length, count);
    f.advance(1);
    assert.equal(f.streams.length, count + 1);
  }
  const stream = f.streams.at(-1);
  stream.emit('ready');
  stream.emit('heartbeat');
  stream.emit('error');
  const count = f.streams.length;
  f.advance(1000);
  assert.equal(f.streams.length, count + 1);
});

test('hidden and offline pages close the stream, clear queued work, and catch up once when resumed', () => {
  const f = fixture();
  f.controller.start('own_fixture');
  const first = f.streams[0];
  first.emit('ready');
  f.environment.document.hidden = true;
  f.dispatch('visibilitychange');
  assert.equal(first.closed, true);
  assert.equal(f.controller.status().state, 'paused');
  assert.equal(f.timers.size, 0);
  f.advance(60000);
  assert.equal(f.streams.length, 1);
  assert.equal(f.changes.length, 0);
  f.environment.navigator.onLine = false;
  f.dispatch('offline');
  assert.equal(f.controller.status().state, 'offline');
  f.environment.document.hidden = false;
  f.dispatch('visibilitychange');
  assert.equal(f.streams.length, 1);
  f.environment.navigator.onLine = true;
  f.dispatch('online');
  assert.equal(f.streams.length, 2);
  f.streams[1].emit('ready');
  f.advance(80);
  assert.deepEqual(f.changes, [{ reason: 'resume' }]);
  first.emit('change');
  first.emit('error');
  first.emit('unauthorized');
  assert.equal(f.controller.status().healthy, true);
  assert.equal(f.unauthorized.length, 0);
});

test('identity changes and stop fence late events and cancel pending callbacks', () => {
  const f = fixture();
  f.controller.start('own_first');
  const first = f.streams[0];
  first.emit('ready');
  f.controller.start('own_second');
  const second = f.streams[1];
  assert.equal(first.closed, true);
  first.emit('unauthorized');
  first.emit('error');
  f.advance(80);
  assert.equal(f.changes.length, 0);
  assert.equal(f.unauthorized.length, 0);
  second.emit('ready');
  f.controller.stop();
  f.advance(60000);
  second.emit('change');
  second.emit('unauthorized');
  assert.equal(f.controller.status().state, 'stopped');
  assert.equal(f.streams.length, 2);
  assert.equal(f.changes.length, 0);
  assert.equal(f.timers.size, 0);
});

test('unauthorized stops all stream work and reports one session error', () => {
  const f = fixture();
  f.controller.start('own_fixture');
  const stream = f.streams[0];
  stream.emit('ready');
  stream.emit('unauthorized');
  stream.emit('unauthorized');
  f.advance(60000);
  assert.equal(f.controller.status().state, 'stopped');
  assert.equal(f.timers.size, 0);
  assert.equal(f.unauthorized.length, 1);
  assert.equal(f.unauthorized[0].status, 401);
  assert.equal(f.changes.length, 0);
});

test('unsupported EventSource retains screen polling and repeated start does not duplicate connections', () => {
  const f = fixture();
  f.environment.EventSource = undefined;
  assert.equal(f.controller.start('own_fixture').state, 'unavailable');
  assert.equal(f.timers.size, 0);
  assert.equal(f.changes.length, 0);
  const g = fixture();
  g.controller.start('own_fixture');
  const stream = g.streams[0];
  stream.emit('ready');
  g.controller.start('own_fixture');
  assert.equal(g.streams.length, 1);
  assert.equal(stream.closed, false);
});

test('a rejecting screen refresh does not break a working invalidation connection', async () => {
  let attempts = 0;
  const f = fixture({
    onChange: async () => {
      attempts++;
      throw new Error('Temporary refresh failure');
    },
  });
  f.controller.start('own_fixture');
  f.streams[0].emit('ready');
  f.advance(80);
  await Promise.resolve();
  f.streams[0].emit('change');
  f.advance(80);
  await Promise.resolve();
  assert.equal(attempts, 2);
  assert.equal(f.controller.status().healthy, true);
});

test('a screen stopping in a status callback cannot leave handshake or reconnect timers behind', () => {
  for (const stopAt of ['connecting', 'unavailable']) {
    let controller;
    const f = fixture({
      onStatus: (value) => {
        if (value.state === stopAt) controller.stop();
      },
    });
    controller = f.controller;
    controller.start('own_fixture');
    if (stopAt === 'unavailable') f.streams[0].emit('error');
    assert.equal(controller.status().state, 'stopped');
    assert.equal(f.timers.size, 0);
    f.advance(60000);
    assert.equal(f.streams.length, 1);
  }
});
