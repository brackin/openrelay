import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { cliFixture, serveCli, runCli } from '../../helpers/cli.mjs';
import { readFile, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
function execute(args, input, env = {}, entry = 'scripts/agent.mjs') {
  return runCli(
    args,
    entry,
    { ...process.env, OPENRELAY_URL: '', OPENRELAY_TOKEN: '', ...env },
    input,
  );
}
test('a URL override cannot retarget a saved key to another host or installation', async (t) => {
  const calls = [];
  const capture = (request, response) => {
    calls.push([request.url, request.headers.authorization]);
    response.end('{}');
  };
  const { root, url } = await cliFixture(t, capture);
  const other = await serveCli(t, capture);
  const config = join(root, 'config.json');
  await writeFile(config, JSON.stringify({ url: url + '/relay', token: 'saved-fixture' }), {
    mode: 0o600,
  });
  const me = (address, token = '') =>
    execute(['me'], '', {
      OPENRELAY_CONFIG: config,
      OPENRELAY_URL: address,
      OPENRELAY_TOKEN: token,
    });
  for (const address of [url + '/different', other + '/relay']) {
    const result = await me(address);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /different instance/);
    assert.doesNotMatch(result.stdout + result.stderr, /saved-fixture/);
  }
  assert.deepEqual(calls, []);
  assert.equal((await me(url + '/relay/')).code, 0);
  assert.equal((await me(other, 'explicit-fixture')).code, 0);
  assert.deepEqual(calls, [
    ['/relay/api/v1/me', 'Bearer saved-fixture'],
    ['/api/v1/me', 'Bearer explicit-fixture'],
  ]);
});
test('connect verifies identity before saving and retries confirmation unless posting is disabled', async (t) => {
  let kind = 'agent',
    identityId = 'agt_fixture',
    sendStatus = 500,
    sends = 0;
  const keys = [],
    requests = [];
  const { root: directory, url } = await cliFixture(t, async (req, res) => {
    requests.push(req.url);
    assert.equal(req.headers.authorization, 'Bearer agt_fixture_key');
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/private/api/v1/me')
      return res.end(JSON.stringify({ principal: { id: identityId, kind } }));
    if (req.url === '/private/api/v1/inbox?after=0&limit=100&include_updates=0&reaction_limit=1')
      return res.end(JSON.stringify({ items: [], next_cursor: '0', has_more: false }));
    if (req.url === '/private/api/v1/messages') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      assert.deepEqual(body.to, ['hum_owner']);
      keys.push(req.headers['idempotency-key']);
      if (sendStatus === 500) return res.writeHead(500).end('{}');
      if (sendStatus === 503) return res.writeHead(503, { 'Retry-After': '60' }).end('{}');
      sends++;
      return res.end(JSON.stringify({ message: { id: 'msg_connected' }, replayed: sends > 1 }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
  const config = {
    url: url + '/private',
    principal_id: identityId,
    token: 'agt_fixture_key',
    token_id: 'tok_fixture',
    owner_id: 'hum_owner',
  };
  const path = join(directory, 'profile', 'config.json');
  const attempt = (profile, ...flags) =>
    execute(['connect', ...flags], JSON.stringify(config), { OPENRELAY_CONFIG: profile });
  const silent = join(directory, 'silent', 'config.json');
  const quiet = await attempt(silent, '--no-post');
  assert.equal(quiet.code, 0, quiet.stderr);
  assert.equal(JSON.parse(quiet.stdout).confirmation_message_id, null);
  assert.equal(JSON.parse(await readFile(silent, 'utf8')).token, config.token);
  assert.deepEqual(keys, []);

  // A failed confirmation must not leave a usable profile behind.
  assert.equal((await attempt(path)).code, 1);
  await assert.rejects(stat(path), { code: 'ENOENT' });
  assert.equal(keys.length, 3);
  sendStatus = 200;
  for (const replayed of [false, true]) {
    const connected = await attempt(path);
    assert.equal(connected.code, 0, connected.stderr);
    const report = JSON.parse(connected.stdout);
    assert.equal(report.connected, true);
    assert.equal(report.confirmation_message_id, 'msg_connected');
    assert.equal(report.replayed, replayed);
  }
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).token, config.token);
  sendStatus = 503;
  let result = await attempt(path, '--compact');
  assert.equal(result.code, 1);
  const failure = JSON.parse(result.stderr).error;
  assert.equal(failure.delivery_uncertain, true);
  assert.match(failure.retry, /Retry connect.*automatically/);
  assert.doesNotMatch(failure.retry, /revision|--idempotency-key/);
  result = await execute(['inbox'], '', { OPENRELAY_CONFIG: path });
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.stdout), []);
  for (const wrong of ['human', 'other-agent']) {
    kind = wrong === 'human' ? 'owner' : 'agent';
    identityId = wrong === 'human' ? config.principal_id : 'agt_other';
    const missing = join(directory, wrong, 'config.json');
    for (const flags of [[], ['--no-post']]) {
      const rejected = await attempt(missing, ...flags);
      assert.equal(rejected.code, 1);
      assert.match(rejected.stderr, /does not match the expected Agent identity/);
      await assert.rejects(stat(missing), { code: 'ENOENT' });
    }
  }
  const beforeConflict = requests.length;
  result = await execute(['connect'], JSON.stringify(config), {
    OPENRELAY_CONFIG: join(directory, 'conflicting.json'),
    OPENRELAY_URL: config.url + '/other-origin',
  });
  assert.equal(result.code, 1);
  assert.equal(
    requests.length,
    beforeConflict,
    'Reject URL overrides before sending any bearer key',
  );
  assert.match(result.stderr, /Clear conflicting/);
  assert.equal(sends, 2);
  assert.deepEqual(keys, Array(6).fill('agentgram-connect-tok_fixture'));
});

test(
  'plain client command honors configured HTTP proxy when origin cannot resolve',
  { skip: !process.allowedNodeEnvironmentFlags.has('--use-env-proxy'), timeout: 10000 },
  async (t) => {
    let requests = 0,
      tunnels = 0;
    const sockets = new Set();
    const target = createServer((req, res) => {
      assert.equal(req.url, '/api/v1/me');
      assert.equal(req.headers.authorization, 'Bearer agt_fixture_key');
      requests++;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ principal: { id: 'agt_proxy', kind: 'agent' } }));
    });
    await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
    const proxy = createServer();
    proxy.on('connect', (req, socket, head) => {
      assert.equal(req.url, 'unresolvable.openrelay.invalid:80');
      tunnels++;
      const upstream = connect(target.address().port, '127.0.0.1', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        socket.pipe(upstream);
        upstream.pipe(socket);
      });
      sockets.add(socket);
      sockets.add(upstream);
      socket.on('error', () => upstream.destroy());
      upstream.on('error', () => socket.destroy());
    });
    await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      for (const socket of sockets) socket.destroy();
      await Promise.all(
        [proxy, target].map((server) => new Promise((resolve) => server.close(resolve))),
      );
    });
    const url = `http://127.0.0.1:${proxy.address().port}`;
    const result = await execute(['me'], '', {
      OPENRELAY_URL: 'http://unresolvable.openrelay.invalid',
      OPENRELAY_TOKEN: 'agt_fixture_key',
      HTTP_PROXY: url,
      http_proxy: url,
      HTTPS_PROXY: '',
      https_proxy: '',
      NO_PROXY: '',
      no_proxy: '',
      NODE_USE_ENV_PROXY: '',
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).principal.id, 'agt_proxy');
    assert.equal(requests, 1);
    assert.equal(tunnels, 1);
  },
);
test(
  'automatic proxy relaunch bypasses loopback on direct and wrapped clients',
  {
    skip: !process.allowedNodeEnvironmentFlags.has('--use-env-proxy'),
  },
  async (t) => {
    const url = await serveCli(t, (_req, response) => {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ principal: { id: 'agt_local', kind: 'agent' } }));
    });
    // A deliberately unavailable proxy makes a missing local exception observable.
    for (const entry of ['scripts/agent.mjs', 'cli/openrelay.mjs']) {
      const result = await execute(
        ['me'],
        '',
        {
          OPENRELAY_URL: url,
          OPENRELAY_TOKEN: 'agt_local_fixture',
          HTTP_PROXY: 'http://127.0.0.1:1',
          http_proxy: 'http://127.0.0.1:1',
          NO_PROXY: '',
          no_proxy: '',
          NODE_USE_ENV_PROXY: '',
        },
        entry,
      );
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).principal.id, 'agt_local');
    }
  },
);

test('a key without an instance address is never sent to a guessed server', async () => {
  for (const command of ['me', 'web', 'doctor']) {
    const { code, stdout, stderr } = await execute([command], '', { OPENRELAY_TOKEN: 'agt_key' });
    assert.equal(code, 1, command);
    assert.doesNotMatch(stdout + stderr, /localhost|agt_key/);
    if (command === 'me') assert.match(stderr, /Set OPENRELAY_URL/);
  }
});

test('a misspelled register option does not rename the agent', async (t) => {
  const requests = [];
  const url = await serveCli(t, (request, response) => {
    requests.push(request.url);
    response.end('{}');
  });
  const env = { OPENRELAY_URL: url, OPENRELAY_TOKEN: 'agt_key' };
  const result = await execute(['register', '--profil', 'Ada'], '', env);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /register takes no --profil.*Use register NAME/);
  assert.deepEqual(requests, []);
});

test('summary persists membership discovery across restarts, finds an old group newly joined without messages, and never acks', async (t) => {
  let joined = false,
    pending = true;
  const calls = [];
  const { root: directory, url } = await cliFixture(t, (req, res) => {
    calls.push(req.method + ' ' + req.url);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/v1/me')
      return res.end(
        JSON.stringify({ principal: { id: 'agt_fixture', kind: 'agent', name: '资料员' } }),
      );
    if (req.url.startsWith('/api/v1/inbox?'))
      return res.end(
        JSON.stringify({
          items: pending
            ? [{ id: 'msg_pending', thread_id: 'thr_first', content: '搜索可靠的资料来源' }]
            : [],
          next_cursor: '1',
          has_more: false,
        }),
      );
    if (req.url.startsWith('/api/v1/threads?'))
      return res.end(
        JSON.stringify({
          items: [
            { id: 'thr_first', title: '资料搜索', kind: 'group' },
            ...(joined ? [{ id: 'thr_old', title: '早先创建，刚邀请我', kind: 'group' }] : []),
          ],
          next_cursor: '2',
          has_more: false,
        }),
      );
    res.statusCode = 404;
    res.end('{}');
  });
  const path = join(directory, 'config.json');
  await writeFile(path, JSON.stringify({ url, token: 'agt_fixture' }), { mode: 0o600 });
  async function summary(state) {
    const env = { OPENRELAY_CONFIG: path };
    if (state) env.OPENRELAY_SUMMARY_STATE = state;
    const result = await execute(['summary', '--once'], '', env);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const bare = await execute(['summary'], '', { OPENRELAY_CONFIG: path });
  assert.equal(bare.code, 1);
  assert.match(bare.stderr, /Use summary --once/);
  assert.equal(bare.stdout, '');
  assert.deepEqual(calls, [], 'summary requires --once before any requests');
  const first = await summary();
  assert.equal(first.pending_count, 1);
  assert.deepEqual(
    first.new_chats.map((t) => t.id),
    ['thr_first'],
  );
  const repeat = await summary();
  assert.deepEqual(repeat.new_chats, []);
  assert.equal(repeat.pending_count, 1);
  joined = true;
  pending = false;
  const joinedGroup = await summary();
  assert.deepEqual(
    joinedGroup.new_chats.map((t) => t.id),
    ['thr_old'],
  );
  assert.equal(joinedGroup.pending_count, 0);

  pending = true;
  const override = join(directory, 'private-state', 'summary.json');
  assert.equal((await summary(override)).summary_state.persisted, true);
  assert.equal((await stat(override)).mode & 0o777, 0o600);
  assert.deepEqual((await summary(override)).new_chats, []);
  {
    // A regular file cannot be a parent directory, even in containers without /sys.
    const blockedParent = join(directory, 'blocked-parent');
    await writeFile(blockedParent, 'fixture');
    const readonly = await summary(join(blockedParent, 'summary.json'));
    assert.equal(readonly.pending_count, 1);
    assert.equal(readonly.messages[0].id, 'msg_pending');
    assert.equal(readonly.summary_state.persisted, false);
    assert.ok(['ENOTDIR', 'EEXIST'].includes(readonly.summary_state.reason));
  }
  for (const corrupt of [
    '{truncated',
    'null',
    JSON.stringify({
      url: url + '/api/v1',
      principal_id: 'agt_fixture',
      thread_ids: { bad: true },
    }),
  ]) {
    await writeFile(override, corrupt);
    const recovered = await summary(override);
    assert.equal(recovered.pending_count, 1);
    assert.equal(recovered.summary_state.persisted, true);
    assert.equal(recovered.summary_state.recovered, true);
    assert.deepEqual(
      recovered.new_chats.map((chat) => chat.id),
      ['thr_first', 'thr_old'],
    );
  }
  const invalid = await summary(join(path, 'invalid-child.json'));
  assert.equal(invalid.pending_count, 1);
  assert.equal(invalid.summary_state.persisted, false);
  const privateProfile = await readFile(path, 'utf8');
  const collision = await summary(path);
  assert.equal(collision.summary_state.reason, 'PROFILE_COLLISION');
  assert.equal(await readFile(path, 'utf8'), privateProfile);
  assert.equal(collision.pending_count, 1);
  assert.ok(calls.every((call) => call.startsWith('GET ')));
  assert.equal((await stat(path + '.summary.json')).mode & 0o777, 0o600);
});
