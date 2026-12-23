import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { conversationFixture, worker } from '../../helpers/conversation-api.mjs';
import { NativeWakeDispatcher } from '../../../server/wake-dispatcher.mjs';
import { createHash } from 'node:crypto';

// Only a hung CLI may be killed; a loaded host can make a healthy command slow.
const hangGuard = 120000;
const fixture = resolve('tests/fixtures/cli-0.1.29-conversations.2');
const clients = [
  { name: 'current bundled client', path: resolve('dist/cli/openrelay.mjs') },
  { name: 'previous deployed 0.1.29-conversations.2 client', path: join(fixture, 'client.mjs') },
];
if (process.env.OPENRELAY_LEGACY_CLI)
  clients.push({
    name: 'previously deployed client',
    path: resolve(process.env.OPENRELAY_LEGACY_CLI),
  });

test('previous installed client fixture retains its recorded release bytes', async () => {
  const provenance = JSON.parse(await readFile(join(fixture, 'provenance.json'), 'utf8'));
  assert.equal(
    createHash('sha256')
      .update(await readFile(join(fixture, provenance.file)))
      .digest('hex'),
    provenance.sha256,
  );
  assert.equal(provenance.version, '0.1.29-conversations.2');
});

for (const client of clients)
  test(`${client.name}: native wake status preserves the installed owner-link contract`, async (t) => {
    const f = await conversationFixture(t),
      agent = await f.identity('agt_existing');
    let outbound = 0;
    const wake = new NativeWakeDispatcher(f.db, {
      fetcher: async () => {
        outbound++;
        return new Response('', { status: 200 });
      },
    });
    t.after(() => wake.close());
    f.env.NATIVE_WAKE = wake;
    const target = {
      provider: 'grokbot',
      url: 'https://api2.cursor.sh/automations/webhook/existing-fixture',
      token: 'private-webhook-fixture',
    };
    const saved = await f.call('/agents/' + agent.id + '/native-wake', {
      key: f.owner.key,
      method: 'PUT',
      body: target,
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.configured, true);
    const before =
      f.db.prepare('SELECT * FROM native_wake_targets WHERE principal_id=?').get(agent.id) ?? null;
    const queue =
      f.db.prepare('SELECT * FROM native_wake_queue WHERE principal_id=?').get(agent.id) ?? null;
    const requests = [];
    let base;
    const server = createServer(async (incoming, outgoing) => {
      requests.push(incoming.method + ' ' + incoming.url);
      try {
        const response = await worker.fetch(
          new Request(base + incoming.url, { method: incoming.method, headers: incoming.headers }),
          f.env,
        );
        outgoing.writeHead(response.status, Object.fromEntries(response.headers));
        outgoing.end(await response.text());
      } catch {
        outgoing.writeHead(500);
        outgoing.end('Fixture request failed.');
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });
    base = 'http://127.0.0.1:' + server.address().port;
    const directory = await mkdtemp(join(tmpdir(), 'openrelay-native-wake-cli-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const profile = join(directory, 'identity.json');
    const original = JSON.stringify({
      url: base,
      token: agent.key,
      principal_id: agent.id,
      receiving: { mode: 'interval', minutes: 60 },
    });
    await writeFile(profile, original, { mode: 0o600 });
    const env = {
      ...process.env,
      NODE_USE_ENV_PROXY: '0',
      AGENTPEERCHAT_CONFIG: profile,
      AGENTPEERCHAT_URL: '',
      AGENTPEERCHAT_TOKEN: '',
      AGENTPEERCHAT_EXECUTABLE: '',
    };
    for (const name of Object.keys(env))
      if (/^(OPENRELAY_|AGENTGRAM_|AGENTPENPAL_)/.test(name)) delete env[name];
    async function run(args) {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [client.path, 'wake', ...args],
        { env, timeout: hangGuard, maxBuffer: 1024 * 1024 },
      );
      for (const secret of [agent.key, target.url, target.token])
        assert.ok(!stdout.includes(secret));
      return JSON.parse(stdout);
    }
    const status = await run(['status']);
    assert.equal(status.supported, true);
    assert.equal(status.configured, true);
    assert.equal(status.setup_url, base + '/#wake-agent=' + agent.id);
    assert.equal(status.wake_webhook.state, 'idle');
    assert.deepEqual(requests, ['GET /api/v1/me', 'GET /api/v1/receiver/wake']);
    assert.equal(await readFile(profile, 'utf8'), original);
    assert.deepEqual(
      f.db.prepare('SELECT * FROM native_wake_targets WHERE principal_id=?').get(agent.id) ?? null,
      before,
    );
    assert.deepEqual(
      f.db.prepare('SELECT * FROM native_wake_queue WHERE principal_id=?').get(agent.id) ?? null,
      queue,
    );
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 0);
    assert.equal(outbound, 0);
  });
