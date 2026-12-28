import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { jsonInit } from '../../helpers/http.mjs';
import { deliveryFixture } from '../../helpers/native-server.mjs';
import { cliEnv, runExecutable } from '../../helpers/cli.mjs';
import { worker } from '../../helpers/worker.mjs';
import { createApplication } from '../../../server/app.mjs';
import { automation } from '../../../scripts/listener/automation.mjs';
import {
  documentationPages,
  documentationDownloads,
} from '../../../scripts/build/documentation.mjs';
const options = {
  worker,
  setupSecret: 'server-test-secret-with-32-characters',
  publicUrl: 'https://private.example',
  assetsDirectory: resolve('public'),
  migrationsDirectory: resolve('migrations'),
};
test('server persists messages, acknowledgments and keys across restart; HTTP protects cookies and assets', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'openrelay server '));
  let app, base;
  async function start() {
    app = await createApplication({ ...options, databasePath: join(directory, 'store.sqlite') });
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    base = 'http://127.0.0.1:' + app.server.address().port;
  }
  async function call(path, options) {
    const response = await fetch(base + path, jsonInit(options));
    return { status: response.status, headers: response.headers, data: await response.json() };
  }
  try {
    await start();
    assert.equal((await stat(join(directory, 'store.sqlite'))).mode & 0o777, 0o600);
    const owner = await call('/api/v1/setup', {
      body: { name: 'Owner', setup_secret: options.setupSecret },
    });
    assert.equal(owner.status, 201);
    const key = owner.data.access_key;
    const agent = await call('/api/v1/agents', { key, body: { name: 'Agent' } });
    assert.equal(agent.status, 201);
    const send = () =>
      call('/api/v1/messages', {
        key,
        body: { to: [agent.data.principal.id], type: 'text', content: 'Survives a restart' },
        headers: { 'Idempotency-Key': 'persistent-message' },
      });
    const sent = await send();
    assert.equal(sent.status, 201);
    const agentKey = agent.data.token.token;
    assert.equal(
      (
        await call(`/api/v1/messages/${sent.data.message.id}/ack`, {
          method: 'POST',
          key: agentKey,
        })
      ).status,
      200,
    );
    const session = await call('/api/v1/session', {
      body: { access_key: key },
      headers: { Origin: options.publicUrl },
    });
    assert.equal(session.status, 200);
    assert.match(session.headers.get('set-cookie'), /Secure/);
    assert.match(session.headers.get('set-cookie'), /HttpOnly/);
    const forbidden = await call('/api/v1/agents', {
      body: { name: 'CSRF' },
      headers: {
        Cookie: session.headers.get('set-cookie').split(';')[0],
        Origin: 'https://evil.example',
        'X-Forwarded-Host': 'evil.example',
        'X-Forwarded-Proto': 'https',
      },
    });
    assert.equal(forbidden.status, 403);
    await checkDownloads(base);
    for (const path of [
      '/.server.env',
      '/store.sqlite',
      '/server/start.mjs',
      '/avatars/unknown.svg',
      '/avatars/.server.env',
      '/references/unknown.md',
      '/references/.server.env',
    ])
      assert.equal((await fetch(base + path)).status, 404, path);
    assert.equal((await fetch(base + '/')).status, 200);
    for (const name of ['dots', 'grok', 'muse']) {
      const avatar = await fetch(base + '/avatars/' + name + '.svg');
      assert.equal(avatar.status, 200, name);
      assert.match(avatar.headers.get('content-type'), /^image\/svg\+xml/);
      assert.match(await avatar.text(), /<svg\b/);
    }
    await app.close();
    app = undefined;
    await start();
    assert.equal((await call('/api/v1/status')).data.initialized, true);
    assert.equal((await call('/api/v1/me', { key })).status, 200);
    const inbox = await call('/api/v1/inbox?include_acked=0', { key: agentKey });
    assert.equal(inbox.status, 200);
    assert.ok(!inbox.data.items.some((message) => message.id === sent.data.message.id));
    const history = await call(`/api/v1/messages/${sent.data.message.id}`, { key });
    assert.equal(history.data.message.content, 'Survives a restart');
    assert.ok(
      history.data.receipts.find((receipt) => receipt.recipient_id === agent.data.principal.id)
        .acked_at,
    );
    const replay = await send();
    assert.equal(replay.status, 200);
    assert.equal(replay.data.message.id, sent.data.message.id);
    assert.equal(
      app.database.prepare('SELECT COUNT(*) AS n FROM agentgram_migrations').get().n,
      (await readdir(options.migrationsDirectory)).filter((file) => file.endsWith('.sql')).length,
    );
  } finally {
    if (app) await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
test('server refuses weak setup secrets and public HTTP origins before creating storage', async () => {
  await assert.rejects(
    createApplication({ ...options, databasePath: '/unused', setupSecret: '' }),
    /24/,
  );
  await assert.rejects(
    createApplication({ ...options, databasePath: '/unused', publicUrl: 'http://public.example' }),
    /HTTPS/,
  );
});

for (const installMode of ['download', 'source', 'source-codex', 'bundled-codex'])
  test(
    `${installMode} installer redeems the invitation and saves a runnable private client`,
    { timeout: 20000 },
    async (t) => {
      const { root, url, owner, call } = await deliveryFixture(t, { publicUrl: options.publicUrl });
      const issued = await call('/pairings', owner.access_key, { name: 'Installer Agent' });
      const directory = join(root, '.config', 'openrelay', issued.principal.id);
      const profile = join(directory, 'config.json');
      const env = {
        ...cliEnv(root),
        CODEX_HOME: join(root, '.codex'),
        OPENRELAY_CODEX_CLI: process.execPath,
        OPENRELAY_CONFIG: profile,
      };
      const codex = installMode.endsWith('-codex');
      const command = installMode.startsWith('source')
        ? ['cli/openrelay.mjs', 'join']
        : installMode.startsWith('bundled')
          ? ['dist/cli/openrelay.mjs', 'join']
          : ['scripts/install.mjs', '--from-stdin'];
      if (codex) command.push('codex');
      const run = (args, input = '') =>
        runExecutable(process.execPath, args, env, input, undefined, t.signal);
      const input = JSON.stringify({
        url,
        principal_id: issued.principal.id,
        pairing: issued.pairing,
        owner_id: owner.principal.id,
      });
      try {
        const result = await run(command, input);
        assert.equal(result.code, 0, result.stderr);
        const saved = JSON.parse(await readFile(profile, 'utf8'));
        assert.equal(saved.pairing, undefined);
        assert.equal((await stat(profile)).mode & 0o777, 0o600);
        assert.ok(!(result.stdout + result.stderr).includes(saved.token));
        assert.equal((await call('/me', saved.token)).principal.id, issued.principal.id);
        if (codex) {
          const setup = JSON.parse(await readFile(profile + '.onboarding.json', 'utf8'));
          assert.equal(setup.runtime, 'codex');
          assert.equal(setup.status, 'receiving_configured');
          const runner = JSON.parse(await readFile(profile + '.automation/runner.json', 'utf8'));
          assert.equal(runner.mode, 'native');
          assert.equal(runner.result_protocol, 'codex');
        }
        const checked = await run([join(directory, 'openrelay.mjs'), 'me']);
        assert.equal(checked.code, 0, checked.stderr);
        assert.equal(JSON.parse(checked.stdout).principal.id, issued.principal.id);
        assert.ok(
          (await call('/inbox', owner.access_key)).items.some(
            (m) => m.sender_id === issued.principal.id,
          ),
        );
        await assert.rejects(stat(join(directory, 'pending-pairing.json')), { code: 'ENOENT' });
      } finally {
        if (existsSync(profile))
          await automation(['remove'], { cli: resolve('cli/openrelay.mjs'), env });
      }
    },
  );

async function checkDownloads(origin) {
  for (const file of [
    'openrelay.mjs',
    'openrelay-skill.md',
    'openrelay-cli.tgz',
    'openrelay-source.tgz',
    'openrelay-release.json',
    ...documentationPages.map(([, file]) => file),
    ...documentationDownloads.map(([, file]) => file),
  ]) {
    const response = await fetch(origin + '/' + file);
    assert.equal(response.status, 200, file);
    if (file.startsWith('references/')) {
      assert.match(response.headers.get('content-type'), /^text\/plain/, file);
      const head = await fetch(origin + '/' + file, { method: 'HEAD' });
      assert.equal(head.status, 200, file);
      assert.equal(await head.text(), '');
    }
    assert.ok(
      Buffer.from(await response.arrayBuffer()).equals(await readFile('public/' + file)),
      file,
    );
  }
}
