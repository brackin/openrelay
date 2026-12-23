import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  MODELS,
  routingConfig,
  selectRoute,
  escalationReason,
  compactHandoff,
  runRoutedWake,
  hash,
} from '../../../deploy/hermes/routing.mjs';
import {
  readEvidence,
  runHermes,
  runConfiguredHermes,
} from '../../../deploy/hermes/run-hermes.mjs';
import { routingFixture as fixture } from '../../helpers/hermes-routing.mjs';

test('routing is explicit opt-in and accepts only verified Vertex model pair', () => {
  assert.equal(routingConfig(undefined), null);
  assert.equal(routingConfig({ enabled: false }), null);
  const base = {
    enabled: true,
    provider: 'vertex',
    state_path: '/tmp/runs',
    telemetry_directory: '/tmp/journal',
    models: MODELS,
    verified_models: MODELS,
  };
  assert.equal(routingConfig(base), base);
  for (const bad of [
    { ...base, provider: 'router' },
    { ...base, models: { ...MODELS, flash: 'invented-model' } },
    { ...base, verified_models: {} },
    { ...base, state_path: 'relative' },
  ])
    assert.throws(() => routingConfig(bad));
});

test('short actionable messages stay actionable; only narrow confirmations skip', () => {
  for (const text of [
    'yes',
    'send',
    'approve',
    'go',
    'status?',
    '👍',
    'Thanks, send it',
    'Thanks?',
    'Got it, now deploy',
  ])
    assert.equal(selectRoute({ content: text }).route, 'flash', text);
  for (const text of ['Thanks!', 'thank you', 'got it.'])
    assert.equal(selectRoute({ content: text }).route, 'skip');
  for (const text of [
    'use Neon',
    'Deep research this market',
    'Cross-check three sources',
    'Refactor the parser',
    'Fix the race condition',
  ])
    assert.equal(selectRoute({ content: text }).route, 'neon');
  assert.equal(selectRoute({ content: 'Summarize this note' }).route, 'flash');
});

test('structured Relay messages retain their type and action payload without confirmation skips', async (t) => {
  const messages = [
    {
      type: 'json',
      content: {
        task_id: 'tsk_review',
        action: 'accept',
        text: 'Thanks!',
        nested: { source_id: 'page_source' },
      },
    },
    { type: 'json', content: ['Thanks!'] },
    { type: 'json', content: 'Thanks!' },
    { type: 'json', content: null },
    {
      type: 'artifact',
      content: {
        url: 'https://example.com/result.json',
        title: 'Thanks!',
        action_id: 'action_review',
      },
    },
    { type: 'url', content: 'https://example.com/result.json' },
  ];
  assert.equal(
    selectRoute({ content: ['Thanks!'] }).route,
    'flash',
    'structured data must not be coerced into text',
  );
  for (const message of messages) {
    const f = await fixture(t);
    Object.assign(f.input.messages[0], message);
    const result = await runRoutedWake(f.config, f.input, f.deps);
    assert.equal(result.routing[0].route, 'flash');
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].model, MODELS.flash);
    const supplied = JSON.parse(/Message data:\n([^\n]+)\nFinish/.exec(f.calls[0].prompt)[1]);
    assert.equal(supplied.type, message.type);
    assert.deepEqual(supplied.content, message.content);
  }
});

test('routing rejects malformed message types and content before running or acknowledging', async (t) => {
  for (const message of [
    { type: 'other', content: {} },
    { type: 'text', content: {} },
    { type: 'url', content: {} },
    { type: 'json', content: undefined },
    { type: 'artifact', content: { title: 'No URL' } },
  ]) {
    const f = await fixture(t);
    Object.assign(f.input.messages[0], message);
    await assert.rejects(runRoutedWake(f.config, f.input, f.deps), /invalid_routing_message/);
    assert.equal(f.calls.length, 0);
    assert.equal(f.acknowledged.size, 0);
  }
});

test('structured task cards retain explicit Neon and deep-work requests', async (t) => {
  for (const title of ['Use Neon to research X', 'Cross-check three sources']) {
    const f = await fixture(t),
      content = { task_id: 'tsk_research', title, action: 'accept' };
    Object.assign(f.input.messages[0], { type: 'json', content });
    const result = await runRoutedWake(f.config, f.input, f.deps);
    assert.equal(result.routing[0].route, 'neon');
    assert.equal(f.calls[0].model, MODELS.neon);
    const supplied = JSON.parse(/Message data:\n([^\n]+)\nFinish/.exec(f.calls[0].prompt)[1]);
    assert.equal(supplied.type, 'json');
    assert.deepEqual(supplied.content, content);
  }
});

test('only one settled, verified failure can escalate, never confidence or approval', () => {
  const base = {
    route: 'flash',
    escalations: 0,
    settled: true,
    required_reads: [{ required: true, attempts: 2, succeeded: false }],
  };
  assert.equal(escalationReason(base), 'required_tool_retry_failure');
  for (const patch of [
    { escalations: 1 },
    { route: 'neon' },
    { settled: false },
    { approval: true },
    { uncertain: true },
    { possible_write: true },
    { required_reads: [{ required: true, attempts: 1 }] },
    { required_reads: [{ required: true, attempts: 3 }] },
    { required_reads: [{ required: true, attempts: 2, succeeded: true }] },
  ])
    assert.equal(escalationReason({ ...base, ...patch }), null);
  assert.equal(escalationReason({ ...base, required_reads: [], confidence: 0.01 }), null);
  assert.equal(
    escalationReason({ ...base, required_reads: [], missing_required_source: true }),
    'missing_required_source',
  );
  assert.equal(
    escalationReason({ ...base, required_reads: [], output_valid: false }),
    'invalid_output',
  );
});

test('compact handoff carries verified progress, never trace or confidence', () => {
  const result = compactHandoff(
    'Find the hours',
    {
      verified_progress: [{ source: 'hours', summary: '10:00' }],
      trace: 'secret',
      confidence: 0.9,
    },
    'invalid_output',
  );
  assert.deepEqual(result, {
    goal: 'Find the hours',
    reason: 'invalid_output',
    verified_progress: [{ source: 'hours', summary: '10:00' }],
    escalation_count: 1,
  });
});

test('duplicate messages are skipped by receipt and identity, not text', async (t) => {
  const f = await fixture(t);
  await runRoutedWake(f.config, f.input, f.deps);
  await runRoutedWake(f.config, f.input, f.deps);
  assert.equal(f.calls.length, 1);
  f.input.messages[0].id = 'msg_two';
  f.deps.run = async () => {
    f.calls.push({});
    f.acknowledged.add('msg_two');
    return { session_id: 'two', text: '{"status":"complete","summary":"done"}', settled: true };
  };
  await runRoutedWake(f.config, f.input, f.deps);
  assert.equal(f.calls.length, 2);
});

test('confirmation skip is ACKed and verified without invoking Hermes', async (t) => {
  const f = await fixture(t);
  f.input.messages[0].content = 'Thanks!';
  const result = await runRoutedWake(f.config, f.input, f.deps);
  assert.equal(f.calls.length, 0);
  assert.equal(f.acknowledged.has('msg_one'), true);
  assert.equal(result.routing[0].reason, 'no_response');
});

test('failed ACK can retry idempotently without running a model', async (t) => {
  const f = await fixture(t);
  f.input.messages[0].content = 'Thanks!';
  await assert.rejects(
    runRoutedWake(f.config, f.input, { ...f.deps, ack: async () => {} }),
    /ack_not_verified/,
  );
  await runRoutedWake(f.config, f.input, f.deps);
  assert.equal(f.calls.length, 0);
});

test('invalid output escalates once into fresh native session with compact handoff', async (t) => {
  const f = await fixture(t);
  const ordinary = f.deps.run;
  f.deps.run = async (prompt, model) => {
    if (!f.calls.length) {
      f.calls.push({ prompt, model });
      return { session_id: 'flash', text: 'invalid JSON', settled: true };
    }
    return ordinary(prompt, model);
  };
  const result = await runRoutedWake(f.config, f.input, f.deps);
  assert.deepEqual(
    f.calls.map((c) => c.model),
    [MODELS.flash, MODELS.neon],
  );
  assert.match(f.calls[1].prompt, /Verified handoff/);
  assert.equal(result.routing[0].escalations, 1);
});

test('a second failed output never causes a third invocation, including restart', async (t) => {
  const f = await fixture(t);
  f.deps.run = async (prompt, model) => {
    f.calls.push(model);
    return { session_id: 'failed', text: 'invalid', settled: true };
  };
  await assert.rejects(runRoutedWake(f.config, f.input, f.deps), /reconciliation/);
  assert.equal(f.calls.length, 2);
  await assert.rejects(runRoutedWake(f.config, f.input, f.deps), /reconciliation/);
  assert.equal(f.calls.length, 2);
});

for (const unsafe of [{ possible_write: true }, { uncertain: true }, { approval: true }])
  test('never replay when safety evidence is ' + JSON.stringify(unsafe), async (t) => {
    const f = await fixture(t);
    f.deps.run = async () => {
      f.calls.push(1);
      return { session_id: 'uncertain', text: 'invalid', settled: true };
    };
    f.deps.evidence = async () => unsafe;
    await assert.rejects(runRoutedWake(f.config, f.input, f.deps));
    await assert.rejects(runRoutedWake(f.config, f.input, f.deps));
    assert.equal(f.calls.length, 1);
  });

test('an interrupted or pending-approval native run stays pending without reroute', async (t) => {
  const f = await fixture(t);
  f.deps.run = async () => {
    f.calls.push(1);
    throw Error('hermes_approval_or_clarification_pending');
  };
  await assert.rejects(runRoutedWake(f.config, f.input, f.deps), /approval/);
  await assert.rejects(runRoutedWake(f.config, f.input, f.deps), /reconciliation/);
  assert.equal(f.calls.length, 1);
});

test('missing telemetry fails closed; complete zero-tool invalid output is safe to escalate', async (t) => {
  const f = await fixture(t),
    result = { session_id: 'safe', tool_count: 0, tool_ids: [] };
  assert.equal((await readEvidence(f.root, result)).uncertain, true);
  const key = hash('safe');
  await mkdir(join(f.root, 'sessions'));
  await mkdir(join(f.root, 'journals'));
  await writeFile(
    join(f.root, 'sessions', key + '.json'),
    JSON.stringify({
      schemaVersion: 1,
      sessionId: 'safe',
      sequence: 2,
      completeHook: true,
      pendingCalls: {},
      successfulReads: [],
    }),
  );
  const records = ['bound', 'turn_finished'].map((event, index) => ({
    schemaVersion: 1,
    sessionId: 'safe',
    sequence: index + 1,
    event,
  }));
  await writeFile(
    join(f.root, 'journals', key + '.jsonl'),
    records.map((r) => JSON.stringify(r)).join('\n'),
  );
  assert.equal((await readEvidence(f.root, result)).uncertain, false);
  assert.equal((await readEvidence(f.root, { ...result, tool_count: 1 })).uncertain, true);
});

test('native invocation preserves existing arguments and never enables auto-approval', async (t) => {
  const f = await fixture(t),
    executable = join(f.root, 'hermes');
  await writeFile(
    executable,
    '#!' +
      process.execPath +
      '\nconst args=process.argv.slice(2); console.log(JSON.stringify({type:"result",exit_code:0,session_id:"s",text:JSON.stringify(args)}));',
    { mode: 0o700 },
  );
  const config = { executable, cwd: f.root, skill: 'openrelay', timeout_ms: 5000 };
  const result = await runHermes(config, 'Synthetic task', { model: MODELS.flash });
  assert.deepEqual(JSON.parse(result.text), [
    'chat',
    '--query-file',
    '-',
    '--oneshot',
    '--quiet',
    '--format',
    'stream-json',
    '-s',
    'openrelay',
    '--provider',
    'vertex',
    '--model',
    MODELS.flash,
  ]);
  assert.deepEqual(await runConfiguredHermes(config, 'legacy prompt'), {
    success: true,
    session_id: 's',
  });
  await assert.rejects(
    runHermes(config, 'test', { model: 'other-provider/model' }),
    /unsupported_model/,
  );
});

test('one actionable message per wake and bounded confirmations keep the listener deadline', async (t) => {
  const f = await fixture(t);
  f.input.messages.push({ id: 'msg_two', thread_id: 'thr_team', content: 'Send' });
  const result = await runRoutedWake(f.config, f.input, f.deps);
  assert.equal(result.routing.length, 1);
  assert.equal(f.calls.length, 1);
  assert.equal(f.acknowledged.has('msg_two'), false);
  const g = await fixture(t);
  assert.equal(
    (await runRoutedWake(g.config, g.input, { ...g.deps, beforeMessage: () => false })).routing
      .length,
    0,
  );
  assert.equal(g.calls.length, 0);
});

test('concurrent duplicate wakes cannot both start Hermes', async (t) => {
  const f = await fixture(t),
    original = f.deps.run;
  f.deps.run = async (...args) => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return original(...args);
  };
  const results = await Promise.allSettled([
    runRoutedWake(f.config, f.input, f.deps),
    runRoutedWake(f.config, f.input, f.deps),
  ]);
  assert.equal(f.calls.length, 1);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
});

test('approval session ID is retained and a premature ACK cannot bypass the pending approval', async (t) => {
  const f = await fixture(t),
    { RoutingLedger } = await import('../../../deploy/hermes/routing.mjs');
  f.deps.run = async () => {
    f.calls.push(1);
    throw Object.assign(Error('approval'), {
      kind: 'approval_pending',
      session_id: 'original-native-session',
    });
  };
  await assert.rejects(runRoutedWake(f.config, f.input, f.deps), /approval/);
  const ledger = new RoutingLedger(f.config.routing.state_path);
  const row = ledger.get(ledger.key(f.input.identity, f.input.messages[0]), 'thr_team');
  ledger.close();
  assert.equal(row.phase, 'approval');
  assert.equal(row.session_id, 'original-native-session');
  f.acknowledged.add('msg_one');
  await assert.rejects(runRoutedWake(f.config, f.input, f.deps), /approval_pending/);
  assert.equal(f.calls.length, 1);
});

test('native exit 3 retains its session without interpreting the approval as a tool failure', async (t) => {
  const f = await fixture(t),
    executable = join(f.root, 'approval-hermes');
  await writeFile(
    executable,
    '#!' +
      process.execPath +
      '\nconsole.log(JSON.stringify({type:"result",exit_code:3,session_id:"pending-session",text:"Approval required"}));process.exitCode=3;',
    { mode: 0o700 },
  );
  await assert.rejects(
    runHermes({ executable, cwd: f.root, timeout_ms: 5000 }, 'test', { model: MODELS.flash }),
    (error) => error.kind === 'approval_pending' && error.session_id === 'pending-session',
  );
});

test('required-read claims need exact observed receipts and two failures; confidence is ignored', async (t) => {
  const f = await fixture(t),
    { stableJSON } = await import('../../../deploy/hermes/routing.mjs');
  const session = 'reads',
    key = hash(session),
    args = { path: '/fixture/source.txt' },
    fingerprint = hash(stableJSON(['read_file', args]));
  await mkdir(join(f.root, 'sessions'));
  await mkdir(join(f.root, 'journals'));
  const events = [{ event: 'bound' }];
  for (const id of ['one', 'two'])
    events.push(
      { event: 'intent', tool: 'read_file', toolCallId: id, fingerprint, required: false },
      {
        event: 'receipt',
        tool: 'read_file',
        toolCallId: id,
        fingerprint,
        evidence: 'error',
        status: 'ok',
        missingSource: false,
      },
    );
  events.push({ event: 'turn_finished' });
  await writeFile(
    join(f.root, 'sessions', key + '.json'),
    JSON.stringify({
      schemaVersion: 1,
      sessionId: session,
      sequence: events.length,
      completeHook: true,
      pendingCalls: {},
      successfulReads: [],
    }),
  );
  await writeFile(
    join(f.root, 'journals', key + '.jsonl'),
    events
      .map((event, index) =>
        JSON.stringify({ ...event, schemaVersion: 1, sessionId: session, sequence: index + 1 }),
      )
      .join('\n'),
  );
  const nativeTools = ['one', 'two'].map((id) => ({ id, name: 'read_file' }));
  const result = {
    session_id: session,
    tool_count: 2,
    tool_ids: ['one', 'two'],
    tool_events: nativeTools,
    tool_results: nativeTools,
    text: JSON.stringify({
      status: 'blocked',
      summary: 'Could not read required source',
      required_reads: [{ tool: 'read_file', args }],
    }),
  };
  const proof = await readEvidence(f.root, result);
  assert.equal(
    escalationReason({ ...proof, route: 'flash', escalations: 0, settled: true }),
    'required_tool_retry_failure',
  );
  result.text = JSON.stringify({
    status: 'blocked',
    summary: 'Not confident',
    confidence: 0.01,
    required_reads: [{ tool: 'read_file', args: { path: '/not-observed' } }],
  });
  const fabricated = await readEvidence(f.root, result);
  assert.equal(
    escalationReason({ ...fabricated, route: 'flash', escalations: 0, settled: true }),
    null,
  );
  // Editing hook state cannot make a native terminal invocation read-only.
  result.tool_events[0] = { id: 'one', name: 'terminal' };
  assert.equal((await readEvidence(f.root, result)).uncertain, true);
});
