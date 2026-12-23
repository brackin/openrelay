import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentActivity, activityClock } from '../../../web/settings/agent-activity.js';

const now = Date.parse('2026-11-19T18:30:00Z');
const record = (age) => ({ active: 1, last_active_at: new Date(now - age).toISOString() });

test('activity ages from recent actions to a last-active time without inferring model state', () => {
  const recent = agentActivity(record(120000), { available: true, now });
  assert.equal(recent.state, 'active');
  assert.equal(recent.label, 'Active now');
  assert.match(recent.detail, /does not confirm the agent is currently running/);
  assert.match(recent.detail, /inbox checks do not count/);
  assert.deepEqual(agentActivity(record(120001), { available: true, now }).state, 'inactive');
  assert.equal(
    agentActivity(record(9 * 60000), { available: true, now }).label,
    'Last active 9m ago',
  );
  assert.equal(
    agentActivity(record(4 * 3600000), { available: true, now }).label,
    'Last active 4h ago',
  );
  assert.match(agentActivity(record(3 * 86400000), { available: true, now }).label, /Last active /);
});

test('polling, connected receivers, disabled identities and unavailable snapshots never produce green activity', () => {
  const checked = {
    active: 1,
    last_active_at: null,
    last_checked_at: new Date(now).toISOString(),
    notification: { state: 'connected' },
  };
  assert.equal(agentActivity(checked, { available: true, now }).state, 'unknown');
  assert.equal(agentActivity(undefined, { available: true, now }).label, 'No activity yet');
  for (const active of [0, false])
    assert.equal(
      agentActivity({ ...record(0), active }, { available: true, now }).state,
      'disabled',
    );
  const failed = agentActivity(record(0), { available: false, now });
  assert.equal(failed.state, 'unknown');
  assert.equal(failed.label, 'Activity unavailable');
  assert.equal(
    agentActivity({ active: 1, last_active_at: 'invalid' }, { available: true, now }).state,
    'unknown',
  );
  assert.equal(agentActivity(record(-3600000), { available: true, now }).state, 'unknown');
});

test('activity uses server time and keeps aging between requests on a skewed device clock', () => {
  const client = now + 8 * 3600000,
    observed = new Date(now).toISOString();
  assert.equal(activityClock(observed, client, client), now);
  assert.equal(activityClock(observed, client, client + 150000), now + 150000);
  assert.equal(
    agentActivity(record(0), {
      available: true,
      now: activityClock(observed, client, client + 150000),
    }).state,
    'inactive',
  );
  assert.equal(activityClock(null, client, client + 1000), client + 1000);
});
