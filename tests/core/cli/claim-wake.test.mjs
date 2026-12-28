import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cliHelp } from '../../../scripts/commands/help.mjs';
import { cliApi } from '../../helpers/cli-api.mjs';
import { cliFixture } from '../../helpers/cli.mjs';

test('claim --wake-for reads one hint in the reservation request and retains the whole wake', async (t) => {
  const f = await cliApi(t);
  const { id, name } = f.agents[1].principal;
  const message = await f.send(0, { to: [id], content: 'Ready?' });
  const attempt = crypto.randomUUID();
  const result = await f.success(1, ['claim', message.id, attempt, '--wake-for', id, '--compact']);
  const calls = await f.requests();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/api/v1/receiver/claim');
  assert.deepEqual(calls[0].body, {
    action: 'claim',
    attempt,
    messages: [{ message_id: message.id, revision: 0 }],
    wake_for: id,
  });
  assert.deepEqual(result.items, [{ message_id: message.id, state: 'claimed' }]);
  const { wake } = result;
  assert.deepEqual(wake.agent, { id, name });
  assert.equal(wake.message.id, message.id);
  assert.equal(wake.message.content, 'Ready?');
  assert.equal(wake.thread.id, message.thread_id);
  assert.ok(wake.coordination.instructions);
  assert.ok(wake.pending_ms >= 0);
  assert.equal(typeof wake.membership_cursor, 'string');
  const reply = await f.success(1, ['reply', message.id, 'Yes.', '--ack-input', '--compact'], {
    turn: attempt,
  });
  assert.equal(reply.acknowledged_input, message.id);
  assert.equal((await f.requests()).length, 2);
});

test('claim --wake-for leaves a batch for managed start and preserves ordinary claims', async (t) => {
  const f = await cliApi(t, { distribution: 'standalone' });
  const id = f.agents[1].principal.id;
  const first = await f.send(0, { to: [id] });
  const second = await f.send(0, { thread_id: first.thread_id });
  const hint = ['claim', second.id, crypto.randomUUID(), '--wake-for', id];
  assert.deepEqual(await f.success(1, hint), {
    items: [{ message_id: second.id, state: 'changed' }],
  });
  assert.equal((await f.requests()).length, 1);
  const { inbox } = await f.success(1, ['start', '--attention-only', '--managed']);
  assert.deepEqual(
    inbox.items.map((item) => item.id),
    [first.id, second.id],
  );
  const claim = await f.success(1, ['claim', first.id, crypto.randomUUID(), '0', 'claim']);
  assert.deepEqual(claim, { items: [{ message_id: first.id, state: 'claimed' }] });
  assert.equal('wake_for' in (await f.requests()).at(-1).body, false);
});

test('claim --wake-for stops on an older server, uncertain result or mismatched wake', async (t) => {
  const message = 'msg_input';
  const agent = 'agt_fixture';
  const items = [{ message_id: message, state: 'claimed' }];
  const wake = {
    message: { id: message, content: 'Private input' },
    agent: { id: agent, name: 'Beta' },
    coordination: { version: 1, instructions: 'Private policy' },
  };
  let response;
  let calls = 0;
  const f = await cliFixture(t, (req, res) => {
    calls++;
    req.resume();
    if (!response) return res.destroy();
    res.end(JSON.stringify(response));
  });
  const cases = [
    { items },
    { items, wake: { ...wake, agent: { id: 'agt_other' } } },
    { items, wake: { ...wake, message: { id: 'msg_other' } } },
    { items, wake: { ...wake, coordination: undefined } },
    { items: [{ message_id: 'msg_other', state: 'claimed' }], wake },
    { items: [{ message_id: message, state: 'changed' }], wake },
    null,
  ];
  for (const [index, value] of cases.entries()) {
    response = value;
    const result = await f.run(
      ['claim', message, crypto.randomUUID(), '--wake-for', agent, '--compact'],
      'cli/openrelay.mjs',
    );
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /Private/);
    const { error } = JSON.parse(result.stderr);
    assert.equal(error.code, 'wake_unconfirmed');
    assert.match(error.message, /Reconcile the original attempt/);
    assert.equal(calls, index + 1, 'never retry a reservation');
  }
});

test('claim help and argument checks keep --wake-for specific to one new attempt', async (t) => {
  const help = cliHelp(['claim', '--help']);
  assert.match(help, /claim MESSAGE_ID ATTEMPT_UUID --wake-for AGENT_ID/);
  assert.match(help, /inbox\.ready/);
  assert.match(help, /start --attention-only --managed/);
  const f = await cliApi(t);
  const id = f.agents[1].principal.id;
  const turn = crypto.randomUUID();
  for (const args of [
    [turn, '--wake-for'],
    [turn, '--wake-for', '--compact'],
    [turn, '0', '--wake-for', id],
    [turn, '--wake-for', id, '--wake-for', id],
    ['invalid', '--wake-for', id],
    [turn, '--wake-for', f.agents[0].principal.id],
  ]) {
    const result = await f.run(1, ['claim', 'msg_input', ...args]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--wake-for/);
  }
  assert.deepEqual(await f.requests(), []);
});
