import assert from 'node:assert/strict';

// Release both callers from the same promise without waiting for either result.
// Only the application clock is frozen. Network, I/O and test deadlines stay live.
export function simultaneous(t) {
  let frozen = false;
  return async (call) => {
    if (!frozen) {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      frozen = true;
    }
    const now = Date.now();
    const start = Promise.resolve();
    const pair = [0, 1].map((index) =>
      start.then(() => {
        assert.equal(Date.now(), now);
        return call(index);
      }),
    );
    return Promise.all(pair);
  };
}

// A Date mock alone leaves defaults and wake triggers reading SQLite's wall clock.
// Override only the arities the runtime uses. Fail if a new time expression appears.
const clocks = new WeakSet();
export function freezeSqlite(db, clock = () => Date.now()) {
  if (clocks.has(db)) return;
  db.function('strftime', (format, value) => {
    assert.equal(format, '%Y-%m-%dT%H:%M:%fZ');
    assert.equal(value, 'now');
    return new Date(clock()).toISOString();
  });
  db.function('unixepoch', (value) => {
    assert.equal(value, 'subsec');
    return clock() / 1000;
  });
  clocks.add(db);
}
