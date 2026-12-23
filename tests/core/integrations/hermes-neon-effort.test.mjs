import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MODELS,
  RoutingLedger,
  selectRoute,
  selectNeonEffort,
  runRoutedWake,
} from '../../../deploy/hermes/routing.mjs';
import { runConfiguredHermes, runHermes } from '../../../deploy/hermes/run-hermes.mjs';
import { routingFixture as fixture } from '../../helpers/hermes-routing.mjs';

test('Neon effort accepts only an explicit opening plain-text preference', () => {
  const cases = [
    ['Use Neon low', 'low'],
    ['USE GEMINI 4 NEON AT MEDIUM EFFORT. Check this.', 'medium'],
    ['Use Neon with high effort to summarize this note', 'high'],
    ['use neon low to research this market', 'low'],
    ['Use Neon medium! Continue.', 'medium'],
  ];
  for (const [content, effort] of cases) {
    assert.deepEqual(
      selectNeonEffort({ content }),
      { effort, reason: 'explicit_override' },
      content,
    );
    assert.deepEqual(
      selectNeonEffort({ type: 'text', content }),
      { effort, reason: 'explicit_override' },
      content,
    );
  }
});

test('quoted, embedded, structured, and unsupported effort words are not overrides', () => {
  for (const content of [
    '"Use Neon high"',
    '`Use Neon high`',
    '```\nUse Neon high\n```',
    'Someone said use Neon high',
    'Use Neon high priority',
    'Use Neon xhigh',
    'Use Neon highest',
  ]) {
    assert.deepEqual(
      selectNeonEffort({ content }),
      { effort: 'medium', reason: 'default' },
      content,
    );
  }
  for (const wake of [
    { type: 'json', content: 'Use Neon low' },
    { type: 'json', content: { title: 'Use Neon low', action: 'accept' } },
    { type: 'artifact', content: { url: 'https://example.invalid/notice', title: 'Use Neon low' } },
  ])
    assert.deepEqual(selectNeonEffort(wake), { effort: 'medium', reason: 'default' });
});

test('deep work takes priority over bounded task wording', () => {
  for (const content of [
    'Deep research this market',
    'Cross-check three sources',
    'Refactor the parser',
    'Fix the race condition',
    'Summarize this note and assess the system architecture',
    'Extract security audit findings from this document',
    'Use Neon to summarize the architectural risks',
  ]) {
    assert.deepEqual(
      selectNeonEffort({ content }),
      { effort: 'high', reason: 'deep_work' },
      content,
    );
  }
  for (const signal of ['deep_research', 'complex_coding', 'multi_source_diligence']) {
    assert.deepEqual(
      selectNeonEffort({ content: 'Summarize this note', signals: { [signal]: true } }),
      { effort: 'high', reason: 'deep_work' },
    );
  }
  assert.deepEqual(
    selectNeonEffort({
      type: 'json',
      content: { action: 'accept', nested: { task: 'Perform a security audit' } },
    }),
    { effort: 'high', reason: 'deep_work' },
  );
  assert.deepEqual(
    selectRoute({ content: 'Summarize the architectural risks' }),
    { route: 'flash', reason: 'routine' },
    'effort classification must not broaden the existing model selector',
  );
});

test('bounded supplied-content tasks and named status lookups use low effort', () => {
  for (const content of [
    'Summarize this note',
    'Summarize the supplied text',
    'Extract the total from this invoice document',
    'Extract the IDs from the provided JSON',
    'Use Neon to check the status of task tsk_launch',
    'Look up the status of task tsk_trip',
  ]) {
    assert.deepEqual(
      selectNeonEffort({ content }),
      { effort: 'low', reason: 'bounded_task' },
      content,
    );
  }
});

test('short actions, unknown context, and multiple steps default to medium effort', () => {
  for (const content of [
    'yes',
    'send',
    'approve',
    'go',
    'status?',
    '👍',
    'Thanks, send it',
    'https://example.invalid/task',
    'Use Neon',
    'Use Neon to send it',
    'Summarize this note then send it',
    'Summarize this note and send it',
    'Extract the IDs from this JSON and publish them',
    'Summarize this note; after that send it',
    'Use Neon to summarize this note. Send it to the team.',
    'Use Neon to summarize this note and email the result.',
    'Use Neon to get the status of task tsk_launch. Find and fix any blockers.',
  ]) {
    assert.deepEqual(
      selectNeonEffort({ content }),
      { effort: 'medium', reason: 'default' },
      content,
    );
  }
  for (const content of [
    { task_id: 'tsk_one', action: 'accept', title: 'Thanks!' },
    { title: 'Summarize this note', action: 'accept' },
    ['Thanks!'],
    null,
  ]) {
    assert.deepEqual(selectNeonEffort({ type: 'json', content }), {
      effort: 'medium',
      reason: 'default',
    });
  }
});

test('Neon runs receive selected effort and report why it was chosen', async (t) => {
  for (const [content, effort, reason] of [
    ['Use Neon low to research this market', 'low', 'explicit_override'],
    ['Use Neon with medium effort.', 'medium', 'explicit_override'],
    ['Use Neon at high effort to summarize this note', 'high', 'explicit_override'],
    ['Cross-check three sources', 'high', 'deep_work'],
    ['Use Neon to check the status of task tsk_launch', 'low', 'bounded_task'],
    ['Use Neon to send it', 'medium', 'default'],
  ]) {
    const f = await fixture(t, content);
    const result = await runRoutedWake(f.config, f.input, f.deps);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].model, MODELS.neon);
    assert.deepEqual(f.calls[0].options, { effort });
    assert.equal(result.routing[0].effort, effort);
    assert.equal(result.routing[0].effort_reason, reason);
  }
});

test('structured task data survives high-effort selection without trusting embedded signals', async (t) => {
  const f = await fixture(t, 'Use Neon to send it'),
    content = {
      task_id: 'tsk_review',
      action: 'accept',
      nested: { description: 'Cross-check three sources', context: { source_id: 'pag_one' } },
    };
  Object.assign(f.input.messages[0], { type: 'json', content });
  const result = await runRoutedWake(f.config, f.input, f.deps);
  assert.equal(f.calls[0].model, MODELS.neon);
  assert.deepEqual(f.calls[0].options, { effort: 'high' });
  assert.equal(result.routing[0].effort_reason, 'deep_work');
  const supplied = JSON.parse(/Message data:\n([^\n]+)\nFinish/.exec(f.calls[0].prompt)[1]);
  assert.equal(supplied.type, 'json');
  assert.deepEqual(supplied.content, content);
  const g = await fixture(t, 'Summarize this note');
  g.input.messages[0].signals = { explicit_neon: true, deep_research: true };
  await runRoutedWake(g.config, g.input, g.deps);
  assert.equal(g.calls[0].model, MODELS.flash);
  assert.deepEqual(g.calls[0].options, {});
  const h = await fixture(t, 'Use Neon to summarize this note');
  h.input.messages[0].signals = { deep_research: true };
  const bounded = await runRoutedWake(h.config, h.input, h.deps);
  assert.equal(h.calls[0].model, MODELS.neon);
  assert.deepEqual(h.calls[0].options, { effort: 'low' });
  assert.equal(bounded.routing[0].effort_reason, 'bounded_task');
});

test('Flash runs receive no Neon effort option', async (t) => {
  const f = await fixture(t, 'Summarize this note');
  const result = await runRoutedWake(f.config, f.input, f.deps);
  assert.equal(f.calls[0].model, MODELS.flash);
  assert.deepEqual(f.calls[0].options, {});
  assert.equal(result.routing[0].route, 'flash');
});

test('the existing verified Flash escalation selects Neon high once', async (t) => {
  const f = await fixture(t, 'Status?'),
    succeed = f.deps.run;
  f.deps.run = async (prompt, model, options) => {
    if (!f.calls.length) {
      f.calls.push({ prompt, model, options });
      return { session_id: 'flash-failed', text: 'invalid JSON', settled: true };
    }
    return succeed(prompt, model, options);
  };
  const result = await runRoutedWake(f.config, f.input, f.deps);
  assert.deepEqual(
    f.calls.map((call) => [call.model, call.options]),
    [
      [MODELS.flash, {}],
      [MODELS.neon, { effort: 'high' }],
    ],
  );
  assert.match(f.calls[1].prompt, /Verified handoff/);
  assert.equal(result.routing[0].escalations, 1);
  assert.equal(result.routing[0].effort, 'high');
  assert.equal(result.routing[0].effort_reason, 'verified_escalation');
});

test('low-effort Neon failure cannot trigger another Neon run, including after restart', async (t) => {
  const f = await fixture(t, 'Use Neon low');
  f.deps.run = async (prompt, model, options) => {
    f.calls.push({ prompt, model, options });
    return { session_id: 'neon-failed', text: 'invalid JSON', settled: true };
  };
  await assert.rejects(runRoutedWake(f.config, f.input, f.deps), /routing_reconciliation_required/);
  await assert.rejects(runRoutedWake(f.config, f.input, f.deps), /routing_reconciliation_required/);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].options, { effort: 'low' });
});

test('high-effort fallback does not bypass approval, uncertain, or possible-write evidence', async (t) => {
  for (const proof of [{ approval: true }, { uncertain: true }, { possible_write: true }]) {
    const f = await fixture(t, 'Status?');
    f.deps.run = async (prompt, model, options) => {
      f.calls.push({ prompt, model, options });
      return { session_id: 'unsafe', text: 'invalid JSON', settled: true };
    };
    f.deps.evidence = async () => proof;
    await assert.rejects(runRoutedWake(f.config, f.input, f.deps));
    await assert.rejects(runRoutedWake(f.config, f.input, f.deps));
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].model, MODELS.flash);
  }
});

test('Neon approval retains the original session and cannot be cleared by an ACK', async (t) => {
  const f = await fixture(t, 'Use Neon low');
  f.deps.run = async (prompt, model, options) => {
    f.calls.push({ prompt, model, options });
    throw Object.assign(Error('approval'), {
      kind: 'approval_pending',
      session_id: 'original-neon-session',
    });
  };
  await assert.rejects(runRoutedWake(f.config, f.input, f.deps), /approval/);
  const ledger = new RoutingLedger(f.config.routing.state_path);
  try {
    const row = ledger.get(ledger.key(f.input.identity, f.input.messages[0]), 'thr_team');
    assert.equal(row.phase, 'approval');
    assert.equal(row.session_id, 'original-neon-session');
  } finally {
    ledger.close();
  }
  f.acknowledged.add('msg_one');
  await assert.rejects(runRoutedWake(f.config, f.input, f.deps), /approval_pending/);
  assert.equal(f.calls.length, 1);
});

test('completed Neon work is deduplicated and narrow confirmations still skip', async (t) => {
  const f = await fixture(t, 'Use Neon high');
  await runRoutedWake(f.config, f.input, f.deps);
  const duplicate = await runRoutedWake(f.config, f.input, f.deps);
  assert.equal(f.calls.length, 1);
  assert.equal(duplicate.routing[0].reason, 'duplicate');
  for (const content of ['Thanks!', 'thank you', 'got it.']) {
    const g = await fixture(t, content);
    const result = await runRoutedWake(g.config, g.input, g.deps);
    assert.equal(g.calls.length, 0);
    assert.equal(result.routing[0].reason, 'no_response');
    assert.equal(g.acknowledged.has('msg_one'), true);
  }
});

async function fakeHermes(t) {
  const root = await mkdtemp(join(tmpdir(), 'atlas-neon-args-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = join(root, 'fake-hermes');
  await writeFile(
    executable,
    '#!' +
      process.execPath +
      '\nconst args = process.argv.slice(2); console.log(JSON.stringify({type:"result",exit_code:0,session_id:"fixture-session",text:JSON.stringify(args)}));',
    { mode: 0o700 },
  );
  return { executable, cwd: root, skill: 'openrelay', timeout_ms: 5000 };
}

test('native argument construction passes each supported Neon effort without auto-approval', async (t) => {
  const config = await fakeHermes(t);
  const base = [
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
    MODELS.neon,
  ];
  for (const effort of ['low', 'medium', 'high']) {
    const result = await runHermes(config, 'Synthetic task', { model: MODELS.neon, effort });
    assert.deepEqual(JSON.parse(result.text), [...base, '--reasoning', effort]);
  }
  const withoutEffort = await runHermes(config, 'Synthetic task', { model: MODELS.neon });
  assert.deepEqual(JSON.parse(withoutEffort.text), base);
});

test('unsupported effort values or non-Neon effort requests fail before launching a process', async (t) => {
  const config = await fakeHermes(t);
  config.executable = join(config.cwd, 'must-not-execute');
  for (const effort of ['', 'xhigh', 'LOW', 'auto', null, 0, true, {}]) {
    await assert.rejects(
      runHermes(config, 'Synthetic task', { model: MODELS.neon, effort }),
      /unsupported_reasoning_effort/,
    );
  }
  for (const model of [MODELS.flash, undefined]) {
    await assert.rejects(
      runHermes(config, 'Synthetic task', { model, effort: 'high' }),
      /unsupported_reasoning_effort/,
    );
  }
});

test(
  'configured wrapper forwards selected effort to the native process using disposable receipts',
  { concurrency: false },
  async (t) => {
    const f = await fixture(t, 'Use Neon at medium effort to research this market');
    const profile = join(f.root, 'synthetic-profile.json'),
      captured = join(f.root, 'native-args.json');
    const executable = join(f.root, 'fake-configured-hermes');
    await writeFile(
      profile,
      JSON.stringify({ ...f.input.identity, token: 'synthetic-fixture-token' }),
    );
    await writeFile(
      executable,
      '#!' +
        process.execPath +
        '\n' +
        'require("node:fs").writeFileSync(' +
        JSON.stringify(captured) +
        ', JSON.stringify(process.argv.slice(2)));\n' +
        'console.log(JSON.stringify({type:"result",exit_code:0,session_id:"configured-fixture",text:JSON.stringify({status:"complete",summary:"done"})}));',
      { mode: 0o700 },
    );
    const originalFetch = globalThis.fetch,
      originalProfile = process.env.OPENRELAY_CONFIG;
    t.after(() => {
      globalThis.fetch = originalFetch;
      if (originalProfile === undefined) delete process.env.OPENRELAY_CONFIG;
      else process.env.OPENRELAY_CONFIG = originalProfile;
    });
    const requests = [];
    globalThis.fetch = async (url, options) => {
      requests.push({ url, options });
      assert.equal(url, 'https://openrelay.example.com/api/v1/messages/msg_one/receipts');
      assert.equal(options.method, 'GET');
      assert.equal(options.headers.Authorization, 'Bearer synthetic-fixture-token');
      return {
        ok: true,
        json: async () => ({
          recipients: [
            {
              recipient_id: 'agt_atlas',
              acked_at: requests.length === 1 ? null : '2026-11-23T00:00:00.000Z',
            },
          ],
        }),
      };
    };
    process.env.OPENRELAY_CONFIG = profile;
    const result = await runConfiguredHermes(
      { ...f.config, executable, cwd: f.root, skill: 'openrelay', timeout_ms: 60000 },
      JSON.stringify(f.input),
    );
    assert.deepEqual(JSON.parse(await readFile(captured, 'utf8')), [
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
      MODELS.neon,
      '--reasoning',
      'medium',
    ]);
    assert.equal(requests.length, 2);
    assert.equal(result.routing[0].effort, 'medium');
    assert.equal(result.routing[0].effort_reason, 'explicit_override');
  },
);
