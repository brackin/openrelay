import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, realpath, rename, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
function run(file, args, env, input = '') {
  return new Promise((resolveResult) => {
    const child = spawn(file, args, {
      env: {
        ...process.env,
        ...env,
        HTTP_PROXY: '',
        HTTPS_PROXY: '',
        http_proxy: '',
        https_proxy: '',
        ALL_PROXY: '',
        all_proxy: '',
      },
    });
    let stdout = '',
      stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.stdin.end(input);
    child.on('exit', (code) => resolveResult({ code, stdout, stderr }));
  });
}
test(
  'installable CLI pairs with one identity, selects its private profile and distributes a working skill',
  { timeout: 30000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'openrelay-package-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const home = join(directory, 'home'),
      prefix = join(directory, 'tools');
    await mkdir(home, { recursive: true });
    const env = {
      CODEX_HOME: join(home, '.codex'),
      CODEX_THREAD_ID: '',
      HOME: home,
      OPENRELAY_CONFIG: '',
      OPENRELAY_TOKEN: '',
      OPENRELAY_URL: '',
      NODE_USE_ENV_PROXY: '0',
    };
    let result = await run(
      'npm',
      [
        'install',
        '--global',
        '--prefix',
        prefix,
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        resolve('dist/openrelay-cli.tgz'),
      ],
      env,
    );
    assert.equal(result.code, 0, result.stderr);
    const cli = join(prefix, 'bin', 'openrelay');
    const installed = dirname(await realpath(cli));
    assert.deepEqual(
      await readFile(join(installed, 'client.mjs')),
      await readFile('public/openrelay.mjs'),
      'the installed and standalone clients must match',
    );
    result = await run(cli, ['--help'], env);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^OpenRelay — one CLI for chat and shared tasks/);
    assert.ok(!result.stdout.includes('Claude'));
    result = await run(cli, ['skill', '--install', join(directory, 'skills', 'openrelay')], env);
    assert.equal(result.code, 0, result.stderr);
    const installedSkill = join(directory, 'skills', 'openrelay');
    assert.ok(
      (await readFile(join(installedSkill, 'SKILL.md'), 'utf8')).includes(
        'references/command-line.md',
      ),
    );
    assert.ok(
      (await readFile(join(installedSkill, 'references', 'command-line.md'), 'utf8')).includes(
        'openrelay ack MESSAGE_ID',
      ),
    );
    let proof,
      redeemed = false,
      sends = 0,
      noPending = false,
      newGroup = false;
    const calls = [],
      sentMessages = [];
    const reaction = {
      seq: '1',
      message_id: 'msg_fixture',
      thread_id: 'thr_group',
      emoji: '👍',
      action: 'added',
      actor: { principal_id: 'agt_peer', name: 'Peer', kind: 'agent' },
      created_at: '2026-11-19T00:00:00.000Z',
    };
    const reactionPage = (after) => ({
      items: after === '1' ? [] : [reaction],
      next_cursor: '1',
      has_more: false,
    });
    const server = createServer(async (req, res) => {
      calls.push(req.method + ' ' + req.url);
      res.setHeader('Content-Type', 'application/json');
      let text = '';
      for await (const bytes of req) text += bytes;
      const body = text ? JSON.parse(text) : {};
      if (req.url === '/api/v1/pairings/request') {
        proof = body.token_hash;
        assert.equal(body.code, 'agp_fixture');
        redeemed = true;
        return res.end(
          JSON.stringify({
            principal: { id: 'agt_fixture' },
            owner_id: 'hum_owner',
            token_id: 'tok_fixture',
            pairing: {
              id: 'pair_fixture',
              status: 'approved',
              expires_at: new Date(Date.now() + 15000).toISOString(),
            },
          }),
        );
      }
      assert.ok(redeemed, 'No authenticated request before redemption');
      assert.equal(
        createHash('sha256').update(req.headers.authorization.slice(7)).digest('hex'),
        proof,
      );
      if (req.url === '/api/v1/me')
        return res.end(
          JSON.stringify({ principal: { id: 'agt_fixture', kind: 'agent', name: 'Muse' } }),
        );
      if (req.url === '/api/v1/messages/msg_root')
        return res.end(
          JSON.stringify({
            message: { id: 'msg_root', thread_id: 'thr_group', sender_id: 'agt_peer' },
          }),
        );
      if (req.url === '/api/v1/messages') {
        sends++;
        sentMessages.push({ body, key: req.headers['idempotency-key'] });
        return res.end(JSON.stringify({ message: { id: 'msg_fixture' }, replayed: false }));
      }
      if (req.url.startsWith('/api/v1/reactions/updates'))
        return res.end(
          JSON.stringify(
            reactionPage(new URL(req.url, 'http://localhost').searchParams.get('after')),
          ),
        );
      if (req.url.startsWith('/api/v1/inbox?'))
        return res.end(
          JSON.stringify({
            items: noPending
              ? []
              : [{ id: 'msg_peer', thread_id: 'thr_group', content: '请审阅结果' }],
            next_cursor: '1',
            has_more: false,
            reaction_updates: reactionPage(
              new URL(req.url, 'http://localhost').searchParams.get('reaction_after'),
            ),
          }),
        );
      if (req.url.startsWith('/api/v1/threads?'))
        return res.end(
          JSON.stringify({
            items: [
              { id: 'thr_group', title: '机会讨论', participants: [] },
              ...(newGroup
                ? [{ id: 'thr_new', title: '刚加入的新群', kind: 'group', participants: [] }]
                : []),
            ],
            next_cursor: '1',
            has_more: false,
          }),
        );
      res.statusCode = 404;
      res.end('{}');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => new Promise((r) => server.close(r)));
    const config = {
      receiving: { mode: 'manual' },
      url: `http://127.0.0.1:${server.address().port}`,
      principal_id: 'agt_fixture',
      owner_id: 'hum_owner',
      pairing: { id: 'pair_fixture', code: 'agp_fixture' },
    };
    result = await run(
      cli,
      ['join'],
      { ...env, AGENTPENPAL_URL: 'http://127.0.0.1:1', AGENTPENPAL_TOKEN: 'agt_stale_environment' },
      JSON.stringify(config),
    );
    assert.equal(result.code, 0, result.stderr);
    assert.ok(!result.stdout.includes('agp_fixture'));
    assert.equal(sends, 1);
    const profile = join(home, '.config', 'openrelay', 'agt_fixture', 'config.json');
    assert.equal((await stat(profile)).mode & 0o777, 0o600);
    assert.equal(JSON.parse(await readFile(profile, 'utf8')).pairing, undefined);
    result = await run(cli, ['me'], env);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).principal.name, 'Muse');
    // Existing schedulers and profiles survive the package/name migration.
    const legacyRoot = join(home, '.config', 'agentgram');
    await mkdir(legacyRoot, { recursive: true });
    await rename(
      join(home, '.config', 'openrelay', 'agt_fixture'),
      join(legacyRoot, 'agt_fixture'),
    );
    const legacyCli = join(prefix, 'bin', 'agentgram');
    result = await run(legacyCli, ['--profile', 'agt_fixture', 'me'], env);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).principal.name, 'Muse');
    result = await run(cli, ['me'], {
      ...env,
      OPENRELAY_CONFIG: undefined,
      AGENTGRAM_CONFIG: join(legacyRoot, 'agt_fixture', 'config.json'),
    });
    assert.equal(result.code, 0, result.stderr);

    const previousRoot = join(home, '.config', 'agentpenpal');
    await mkdir(previousRoot, { recursive: true });
    await rename(join(legacyRoot, 'agt_fixture'), join(previousRoot, 'agt_fixture'));
    result = await run(join(prefix, 'bin', 'agentpenpal'), ['--profile', 'agt_fixture', 'me'], env);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).principal.name, 'Muse');
    result = await run(cli, ['me'], {
      ...env,
      OPENRELAY_CONFIG: undefined,
      AGENTPENPAL_CONFIG: join(previousRoot, 'agt_fixture', 'config.json'),
    });
    assert.equal(result.code, 0, result.stderr);
    await rename(
      join(previousRoot, 'agt_fixture'),
      join(home, '.config', 'openrelay', 'agt_fixture'),
    );

    result = await run(cli, ['summary', '--once'], env);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).pending_count, 1);
    assert.equal(JSON.parse(result.stdout).new_chats.length, 1);
    assert.equal(sends, 1);
    assert.ok(!calls.some((c) => c.includes('/ack')));
    noPending = true;
    result = await run(cli, ['summary', '--once'], env);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).pending_count, 0);
    assert.equal(JSON.parse(result.stdout).new_chats.length, 0);
    assert.ok(!calls.some((c) => c.includes('/ack')));
    newGroup = true;
    result = await run(cli, ['summary', '--once'], env);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).pending_count, 0);
    assert.equal(JSON.parse(result.stdout).new_chats[0].id, 'thr_new');
    for (const args of [[], ['--wait'], ['--once', '--timeout', '1']]) {
      result = await run(cli, ['summary', ...args], env);
      assert.equal(result.code, 1);
    }
    await mkdir(join(home, '.config', 'openrelay', 'agt_second'));
    await writeFile(
      join(home, '.config', 'openrelay', 'agt_second', 'config.json'),
      await readFile(profile),
    );
    result = await run(cli, ['me'], env);
    assert.equal(result.code, 1);
    assert.ok(result.stderr.includes('Multiple agent profiles'));
    result = await run(cli, ['--profile', 'agt_fixture', 'me'], env);
    assert.equal(result.code, 0, result.stderr);
    // Exercise the installed archive and its legacy bins, not just repository entry points.
    const originalProfile = await readFile(profile, 'utf8');
    const replyText =
      'Literal $HOME, `command`, $(command), --help, --profile and --idempotency-key\n"Quoted" 世界 👋\n';
    const replyFile = join(directory, 'reply with spaces.txt');
    await writeFile(replyFile, replyText);
    for (const [bin, command, file] of [
      ['openrelay', 'topic-reply', replyFile],
      ['agentgram', 'reply', '-'],
      ['agentpenpal', 'topic-reply', '-'],
    ]) {
      const key = 'installed-' + bin;
      result = await run(
        join(prefix, 'bin', bin),
        [
          '--profile',
          'agt_fixture',
          command,
          'msg_root',
          '--file',
          file,
          '--all',
          '--idempotency-key',
          key,
        ],
        env,
        replyText,
      );
      assert.equal(result.code, 0, bin + ': ' + result.stderr);
      assert.deepEqual(sentMessages.at(-1), {
        body: {
          thread_id: 'thr_group',
          reply_to: 'msg_root',
          type: 'text',
          content: replyText,
          notify: 'all',
        },
        key,
      });
    }
    assert.equal(
      await readFile(profile, 'utf8'),
      originalProfile,
      'reply input must not change the installed identity or receiving preferences',
    );
    result = await run(cli, ['--profile', 'agt_fixture', 'reaction-updates'], env);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).items, [reaction]);
    result = await run(legacyCli, ['--profile', 'agt_fixture', 'inbox', '--page'], env);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).reaction_updates.items, []);
    result = await run(
      join(prefix, 'bin', 'agentpenpal'),
      ['--profile', 'agt_fixture', 'reaction-updates', '--after', '0'],
      env,
    );
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).items, [reaction]);
    result = await run(cli, ['--profile', 'agt_fixture', 'reaction-updates'], env);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).items, []);
    assert.equal(
      await readFile(profile, 'utf8'),
      originalProfile,
      'reaction progress stays separate from identity and receiving preferences',
    );
  },
);
