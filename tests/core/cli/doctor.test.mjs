import test from 'node:test';
import assert from 'node:assert/strict';
import { doctor } from '../../../scripts/commands/doctor.mjs';
import { clientMetadata, clientReleaseMetadata } from '../../../scripts/update/version.mjs';
const time = Date.parse('2026-10-15T12:00:00Z');
function options(overrides = {}) {
  return {
    token: 'private-fixture',
    url: 'https://example.test',
    now: time,
    config: { principal_id: 'agt_peer' },
    client: {
      version: '0.1.56-chat-polish.1',
      executable: '/private/agent-host/openrelay-client.mjs',
      distribution: 'standalone',
    },
    request: async ({ path }) => {
      if (path === '/me') return { principal: { id: 'agt_peer', name: 'Muse', kind: 'agent' } };
      if (path === '/status') return { version: '0.1.55-chat.1' };
      if (path === '/probe') return { agent: { id: 'agt_peer' }, pending: true };
      if (path === '/receiver/wake')
        return { supported: true, configured: false, wake_webhook: null, verification: null };
      throw new Error('Unexpected request ' + path);
    },
    listenerStatus: async () => ({ installed: false }),
    ...overrides,
  };
}
test('doctor is read-only and distinguishes connection from native/manual receiving', async () => {
  const calls = [];
  const settings = options();
  const report = await doctor({
    ...settings,
    request: async (target, { signal, ...rest }) => {
      assert.deepEqual(rest, {});
      assert.equal(signal.aborted, false);
      assert.equal(target.method, 'GET');
      calls.push(target.path);
      return settings.request(target);
    },
  });
  assert.deepEqual(calls, ['/me', '/status', '/probe', '/receiver/wake']);
  assert.equal(report.connected, true);
  assert.equal(report.pending, true);
  assert.equal(report.state, 'connected_manual_or_external');
  assert.equal(report.receiving.verified, false);
  assert.ok(!JSON.stringify(report).includes('private-fixture'));
  assert.equal(report.client.version, '0.1.56-chat-polish.1');
  assert.equal(report.client.executable, 'openrelay-client.mjs');
  assert.equal(report.client.distribution, 'standalone');
  assert.ok(!JSON.stringify(report).includes('/private/agent-host'));
  assert.deepEqual(report.features.mcp_host, {
    tool_catalog: 'not_inspected',
    event_subscription: 'not_inspected',
  });
});
test('a rejected identity cancels the other doctor reads without starting listener checks', async () => {
  const cancelled = [];
  const result = await doctor(
    options({
      request: async ({ path }, { signal }) => {
        if (path === '/me') return { principal: { id: 'agt_other', kind: 'agent' } };
        return new Promise((_, reject) =>
          signal.addEventListener('abort', () => {
            cancelled.push(path);
            reject(signal.reason);
          }),
        );
      },
      listenerStatus: () => assert.fail('Do not check a different identity'),
    }),
  );
  assert.equal(result.connected, false);
  assert.deepEqual(cancelled, ['/status', '/probe', '/receiver/wake']);
});
test('doctor sends its four reads together and reports them in the usual order', async () => {
  const settings = options();
  const expected = await doctor(settings);
  const started = [];
  let allStarted;
  const together = new Promise((done) => (allStarted = done));
  const report = await doctor({
    ...settings,
    request: async (target) => {
      started.push(target.path);
      if (started.length === 4) allStarted();
      // Each read waits for all four to start, so reads sent one by one would time out.
      let timer;
      await Promise.race([
        together,
        new Promise((_, fail) => (timer = setTimeout(() => fail(new Error('sent alone')), 2000))),
      ]).finally(() => clearTimeout(timer));
      // The last read sent answers first: the report must not depend on which answer arrives first.
      await new Promise((done) => setTimeout(done, 10 * (4 - started.indexOf(target.path))));
      return settings.request(target);
    },
  });
  assert.deepEqual(started, ['/me', '/status', '/probe', '/receiver/wake']);
  assert.equal(JSON.stringify(report), JSON.stringify(expected));
});
test('missing credentials, conflicting overrides and mismatched identities do not report connected', async () => {
  for (const overrides of [
    { token: undefined },
    { config: { token: 'different' } },
    { config: { principal_id: 'agt_other' } },
    {
      request: async () => {
        throw new Error('secret-fixture');
      },
    },
  ]) {
    const report = await doctor(options(overrides));
    assert.equal(report.ok, false);
    assert.equal(report.connected, false);
    assert.ok(!JSON.stringify(report).includes('secret-fixture'));
  }
});
test('timer installation alone is unverified; verified receiving requires actual processing and ACK', async () => {
  const status = {
    installed: true,
    active: true,
    enabled: true,
    interval_seconds: 60,
    task_id: 'fixture.timer',
  };
  let report = await doctor(options({ listenerStatus: async () => status }));
  assert.equal(report.state, 'receiving_unverified');
  status.last_check = { checked_at: new Date(time).toISOString(), success: true };
  status.last_model_check = {
    success: true,
    model_started: true,
    model_finished_at: new Date(time - 1000).toISOString(),
  };
  report = await doctor(options({ listenerStatus: async () => status }));
  assert.equal(report.state, 'receiving_unverified');
  status.last_model_check.acknowledged = 1;
  report = await doctor(options({ listenerStatus: async () => status }));
  assert.equal(report.state, 'receiving_verified');
  assert.equal(report.receiving.verified, true);
  for (const changes of [
    { active: false },
    {
      last_check: {
        checked_at: new Date(time).toISOString(),
        success: false,
        error: 'secret-fixture',
      },
    },
    { last_check: { checked_at: new Date(time - 3600000).toISOString(), success: true } },
  ]) {
    report = await doctor(options({ listenerStatus: async () => ({ ...status, ...changes }) }));
    assert.equal(report.state, 'needs_attention');
    assert.equal(report.receiving.verified, false);
    assert.ok(!JSON.stringify(report).includes('secret-fixture'));
  }
  // A new turn can be running while a previous acknowledged turn still proves processing.
  status.last_check.model_started = true;
  report = await doctor(options({ listenerStatus: async () => status }));
  assert.equal(report.receiving.mode, 'checking');
  assert.equal(report.receiving.verified, true);
  assert.equal(report.state, 'receiving_verified');
  assert.deepEqual(
    report.checks.find((check) => check.id === 'receiving'),
    {
      id: 'receiving',
      status: 'pass',
      message: 'A model turn is currently checking the mailbox.',
    },
  );
});
test('missing probe support and corrupt local state are explicit instead of being called healthy', async () => {
  const report = await doctor(
    options({
      request: async ({ path }) => {
        if (path === '/me') return { principal: { id: 'agt_peer', kind: 'agent' } };
        throw new Error('404');
      },
      listenerStatus: async () => {
        throw new Error('secret-local-state');
      },
    }),
  );
  assert.equal(report.connected, true);
  assert.equal(report.ok, false);
  assert.ok(report.checks.find((c) => c.id === 'mailbox' && c.status === 'warn'));
  assert.ok(!JSON.stringify(report).includes('secret-local-state'));
});
test('doctor presents only a valid packaged server revision', async () => {
  const valid = 'ab'.repeat(32);
  for (const revision of [valid, undefined, 'private path', [valid], valid.slice(1)]) {
    const settings = options();
    const report = await doctor({
      ...settings,
      request: async (target) =>
        target.path === '/status' ? { version: '0.2.1', revision } : settings.request(target),
    });
    assert.equal(report.server.version, '0.2.1');
    assert.equal(report.server.revision, revision === valid ? valid : undefined);
  }
});

test('an old active executable is distinguished from a newer server', async () => {
  const report = await doctor(
    options({
      client: {
        version: '0.1.34-reactions-cli.1',
        executable: '/private/old/openrelay.mjs',
        distribution: 'standalone',
      },
    }),
  );
  assert.equal(report.connected, true);
  assert.equal(report.client.update_available, true);
  assert.equal(report.server.version, '0.1.55-chat.1');
  assert.ok(
    report.next.some(
      (item) => item.includes('same private profile') && item.includes('openrelay update'),
    ),
  );
  assert.ok(!JSON.stringify(report).includes('/private/old'));
});
test('update guidance names the update command without inventing paths or performing updates', async () => {
  for (const distribution of ['package', 'standalone', 'source', 'unknown']) {
    const settings = options({
        client: {
          version: '0.1.34-reactions-cli.1',
          executable: '/private/host/actual-client.mjs',
          distribution,
        },
      }),
      calls = [];
    const report = await doctor({
      ...settings,
      request: async (...args) => {
        calls.push(args);
        return settings.request(...args);
      },
    });
    assert.equal(report.client.update_guidance.method, distribution);
    assert.equal(
      report.client.update_guidance.guide_path,
      '/references/installation.md#update-an-existing-client',
    );
    assert.equal(report.client.update_guidance.command, 'openrelay update');
    const text = report.client.update_guidance.steps.join(' ');
    assert.match(text, /openrelay update --check, then openrelay update/);
    assert.match(text, /keeps your identity, profile and receiving setup/);
    assert.match(text, /self-updates are off/);
    assert.ok(
      !text.includes('/private/host') && !text.includes('npm install --global'),
      'guide never guesses the host installation prefix',
    );
    assert.deepEqual(
      calls.map((call) => call[0].path),
      ['/me', '/status', '/probe', '/receiver/wake'],
    );
    assert.ok(calls.every(([route]) => route.method === 'GET'));
  }
  assert.deepEqual(
    await clientMetadata({
      version: '0.1.56-chat-polish.1',
      executable: '/private/host/apc.mjs',
      distribution: 'standalone',
    }),
    { version: '0.1.56-chat-polish.1', executable: 'apc.mjs', distribution: 'standalone' },
  );
});
test('version checks handle prerelease revisions and preserve unknown rather than invent support', async () => {
  for (const [local, remote, expected] of [
    ['0.1.56-chat-polish.2', '0.1.56-chat-polish.10', true],
    ['0.1.56-chat-polish.10', '0.1.56-chat-polish.2', false],
    ['0.1.56-chat-polish.1', '0.1.56', true],
    ['0.1.56', '0.1.56-chat-polish.1', false],
    ['0.1.56+build.1', '0.1.56+build.2', false],
  ]) {
    const settings = options({ client: { version: local } });
    const report = await doctor({
      ...settings,
      request: async ({ path }) =>
        path === '/status' ? { version: remote } : settings.request({ path }),
    });
    assert.equal(report.client.update_available, expected, `${local} vs ${remote}`);
  }
  const settings = options({
    client: {
      version: 'not-a-version',
      executable: '/private/token\nsecret',
      distribution: 'private-value',
    },
  });
  const report = await doctor({
    ...settings,
    request: async ({ path }) =>
      path === '/status' ? { version: '/secret/server-path' } : settings.request({ path }),
  });
  assert.equal(report.connected, true);
  assert.equal(report.client.version, null);
  assert.equal(report.client.executable, null);
  assert.equal(report.client.distribution, 'unknown');
  assert.equal(report.server.version, null);
  assert.equal(report.checks.find((check) => check.id === 'versions').status, 'warn');
  assert.doesNotMatch(JSON.stringify(report), /secret|private-value/);
});
test('webhook support, configuration and acceptance never substitute for processing evidence', async () => {
  const settings = options();
  const run = (data) =>
    doctor({
      ...settings,
      request: async ({ path }) => (path === '/receiver/wake' ? data : settings.request({ path })),
    });
  const wake = {
    supported: true,
    configured: true,
    wake_webhook: {
      provider: 'grokbot',
      state: 'accepted',
      last_accepted_at: new Date(time).toISOString(),
      token: 'hidden-secret',
    },
    verification: null,
    setup_url: 'https://private.example/?token=hidden-secret',
  };
  let report = await run({ supported: true, configured: false });
  assert.equal(report.wake.supported, true);
  assert.equal(report.wake.configured, false);
  assert.equal(report.receiving.verified, false);
  report = await run(wake);
  assert.equal(report.wake.configured, true);
  assert.equal(report.wake.last_accepted_at, new Date(time).toISOString());
  assert.equal(report.wake.processing_verified, false);
  assert.equal(report.wake.verification, null);
  assert.equal(report.receiving.mode, 'webhook');
  assert.equal(report.receiving.verified, false);
  assert.ok(!JSON.stringify(report).includes('hidden-secret'));
  // Historical proof cannot verify a current receiver, even if every field is present.
  report = await run({
    ...wake,
    verification: {
      message_id: 'msg_fixture',
      thread_id: 'thr_fixture',
      state: 'verified',
      created_at: new Date(time - 3000).toISOString(),
      reply_at: new Date(time - 2000).toISOString(),
      acked_at: new Date(time - 1000).toISOString(),
    },
  });
  assert.equal(report.wake.verification, null);
  assert.equal(report.wake.processing_verified, false);
  assert.equal(report.receiving.verified, false);
  report = await run({ ...wake, wake_webhook: { ...wake.wake_webhook, state: 'failed' } });
  assert.equal(report.state, 'needs_attention');
});
test('partial remote failures preserve identity and independent local receiving evidence', async () => {
  const settings = options();
  for (const failing of ['/status', '/receiver/wake']) {
    const report = await doctor({
      ...settings,
      request: async ({ path }) => {
        if (path === failing) throw Error('private-server-error');
        return settings.request({ path });
      },
      listenerStatus: async () => ({
        installed: true,
        active: true,
        enabled: true,
        last_model_check: {
          success: true,
          model_started: true,
          acknowledged: 1,
          model_finished_at: new Date(time).toISOString(),
        },
      }),
    });
    assert.equal(report.connected, true);
    assert.equal(report.pending, true);
    assert.equal(report.receiving.verified, true);
    assert.equal(report.state, 'receiving_verified');
    assert.ok(!JSON.stringify(report).includes('private-server-error'));
  }
});
test('coordination client metadata advertises updates only for a verified older executable version', async () => {
  const older = await clientReleaseMetadata(
    { version: '0.1.0', distribution: 'standalone', executable: '/private/client/openrelay.mjs' },
    '0.2.0',
  );
  assert.equal(older.update_available, true);
  assert.equal(older.executable, 'openrelay.mjs');
  assert.match(older.update_guidance.guide_path, /installation/);
  assert.match(older.update_guidance.steps.join(' '), /openrelay update/);
  for (const [installed, latest, expected] of [
    ['0.2.0', '0.2.0', false],
    ['0.3.0', '0.2.0', false],
    ['invalid', '0.2.0', null],
    ['0.2.0', 'unknown', null],
  ]) {
    const value = await clientReleaseMetadata({ version: installed }, latest);
    assert.equal(value.update_available, expected);
    assert.equal(Object.hasOwn(value, 'update_guidance'), false);
  }
});
