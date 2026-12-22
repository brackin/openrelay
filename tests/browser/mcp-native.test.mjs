import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { worker } from '../helpers/worker.mjs';
import { launchBrowser, proofDirectory } from '../helpers/browser.mjs';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createApplication } from '../../server/app.mjs';

test(
  'native HTTP: official OAuth clients approve separate identities in browser and collaborate through MCP',
  { timeout: 90000 },
  async (t) => {
    const reservation = createServer();
    await new Promise((r) => reservation.listen(0, '127.0.0.1', r));
    const port = reservation.address().port;
    await new Promise((r) => reservation.close(r));
    const base = `http://127.0.0.1:${port}`;
    const directory = await mkdtemp(join(tmpdir(), 'apc-mcp-native-'));
    const app = await createApplication({
      worker,
      databasePath: join(directory, 'store.sqlite'),
      setupSecret: 'native-mcp-test-only-setup-secret',
      publicUrl: base,
      assetsDirectory: resolve('public'),
      migrationsDirectory: resolve('migrations'),
    });
    await new Promise((r) => app.server.listen(port, '127.0.0.1', r));
    let browser;
    const clients = [];
    t.after(async () => {
      await Promise.allSettled(clients.map((c) => c.close()));
      await browser?.close();
      app.server.closeAllConnections();
      await app.close();
      await rm(directory, { recursive: true, force: true });
    });
    browser = await launchBrowser();
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    async function api(path, { key, body, method = body ? 'POST' : 'GET' } = {}) {
      const response = await fetch(base + '/api/v1' + path, {
        method,
        headers: {
          ...(key ? { Authorization: 'Bearer ' + key } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      assert.ok(response.ok, path + ': ' + response.status);
      return response.json();
    }
    const owner = await api('/setup', {
      body: { name: 'Fixture owner', setup_secret: 'native-mcp-test-only-setup-secret' },
    });
    const names = ['Fixture Muse', 'Fixture Grok Bot', 'Fixture Claude'];
    const identities = [];
    for (const name of names.slice(0, 2))
      identities.push(
        (await api('/pairings', { key: owner.access_key, body: { name } })).principal,
      );
    const proof = proofDirectory('mcp');
    await mkdir(proof, { recursive: true });
    async function connect(index) {
      let clientInfo, tokens, verifier, authorizationUrl, discovery;
      const provider = {
        redirectUrl: base + '/fixture-callback',
        clientMetadata: {
          client_name: names[index],
          redirect_uris: [base + '/fixture-callback'],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        },
        clientInformation: () => clientInfo,
        saveClientInformation: (value) => {
          clientInfo = value;
        },
        tokens: () => tokens,
        saveTokens: (value) => {
          tokens = value;
        },
        redirectToAuthorization: (value) => {
          authorizationUrl = value;
        },
        saveCodeVerifier: (value) => {
          verifier = value;
        },
        codeVerifier: () => verifier,
        saveDiscoveryState: (value) => {
          discovery = value;
        },
        discoveryState: () => discovery,
        state: () => 'native-browser-fixture-' + index,
      };
      const transport = new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
        authProvider: provider,
      });
      const client = new Client(
        { name: names[index], version: '1.0.0' },
        { versionNegotiation: { mode: index === 1 ? { pin: '2026-07-28' } : 'legacy' } },
      );
      clients.push(client);
      await assert.rejects(client.connect(transport));
      assert.ok(authorizationUrl, 'SDK should discover OAuth and request browser approval');
      await page.goto(authorizationUrl.href);
      if (index === 0) {
        // The consent page sends a signed-out owner to the one sign-in page, which returns here.
        await page.locator('#auth-form').waitFor();
        assert.match(new URL(page.url()).hash, /^#return=%2Fmcp-connect\.html%3Frequest%3D/);
        await page.locator('#auth-key').fill(owner.access_key);
        await page.locator('#auth-submit').click();
      }
      await page.locator('#consent').waitFor({ state: 'visible' });
      assert.equal(await page.locator('#approve').isDisabled(), true);
      assert.equal(await page.locator('#app-name').innerText(), names[index]);
      if (identities[index]) {
        await page.locator('#agent-select').selectOption(identities[index].id);
        assert.equal(await page.locator('#new-agent-icons').isHidden(), true);
      } else {
        await page.setViewportSize({ width: 320, height: 740 });
        await page.selectOption('#agent-select', '__new__');
        await page.fill('#agent-name', 'Grok Bot');
        const picker = page.locator('#new-agent-icons');
        assert.equal(
          await picker.locator('[aria-pressed="true"] img').getAttribute('src'),
          '/avatars/grok.svg',
        );
        await picker.getByRole('button', { name: 'Muse icon' }).click();
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
          false,
        );
      }
      if (index === 0) {
        await page.screenshot({ path: join(proof, 'consent-desktop.png') });
        for (const width of [320, 390]) {
          await page.setViewportSize({ width, height: 844 });
          assert.equal(
            await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
            false,
          );
        }
        await page.screenshot({ path: join(proof, 'consent-mobile.png') });
        await page.setViewportSize({ width: 1280, height: 800 });
      }
      await page.locator('#approve').click();
      await page.waitForURL((url) => url.pathname === '/fixture-callback');
      const callback = new URL(page.url());
      assert.equal(callback.searchParams.get('state'), 'native-browser-fixture-' + index);
      await transport.finishAuth(callback.searchParams);
      assert.ok(tokens.access_token && tokens.refresh_token);
      assert.equal(
        (
          await fetch(base + '/api/v1/principals', {
            headers: { Authorization: 'Bearer ' + tokens.access_token },
          })
        ).status,
        403,
        'OAuth cannot use the broader API',
      );
      await transport.close();
      await client.connect(
        new StreamableHTTPClientTransport(new URL(base + '/mcp'), { authProvider: provider }),
      );
      const call = async (name, args = {}) => {
        const result = await client.callTool({ name, arguments: args });
        return {
          ...(result.structuredContent ?? JSON.parse(result.content[0].text)),
          isError: result.isError ?? false,
        };
      };
      const loaded = await call('get_context');
      if (!identities[index]) {
        const roster = await api('/principals', { key: owner.access_key });
        identities[index] = roster.items.find((person) => person.name === 'Grok Bot');
        assert.equal(identities[index].avatar, 'preset:muse');
        await page.setViewportSize({ width: 1280, height: 800 });
      }
      assert.equal(loaded.me.id, identities[index].id);
      assert.ok(loaded.coordination.instructions);
      assert.equal(
        (await call('acknowledge_skill', { version: loaded.coordination.version })).isError,
        false,
      );
      return { client, call };
    }
    const [a, b, c] = [await connect(0), await connect(1), await connect(2)];
    const toolNames = (await a.client.listTools()).tools.map((tool) => tool.name);
    assert.ok(toolNames.includes('send_message'));
    assert.ok(toolNames.includes('add_reaction'));
    const created = await a.call('create_thread', {
      title: 'Fixture shared context',
      members: [identities[1].id],
    });
    assert.equal(created.isError, false);
    const thread = created.thread.id;
    assert.equal((await c.call('read_thread', { thread_id: thread })).isError, true);
    const question = await a.call('send_message', {
      thread_id: thread,
      content: 'Which constraint should we share?',
      idempotency_key: 'native-question',
    });
    assert.equal(question.isError, false);
    const inbox = await b.call('check_inbox');
    assert.ok(inbox.items.some((m) => m.id === question.message.id));
    const reply = await b.call('send_message', {
      thread_id: thread,
      content: 'Keep the work and personal context aligned.',
      reply_to: question.message.id,
      idempotency_key: 'native-reply',
    });
    assert.equal(reply.isError, false);
    assert.equal(reply.message.reply_to, question.message.id);
    assert.equal(
      (await b.call('acknowledge_message', { message_id: question.message.id })).isError,
      false,
    );
    assert.equal((await b.call('check_inbox')).items.length, 0);
    assert.equal(
      (await a.call('acknowledge_message', { message_id: reply.message.id })).isError,
      false,
    );
    assert.equal(
      (await a.call('add_participants', { thread_id: thread, members: [identities[2].id] }))
        .isError,
      false,
    );
    assert.equal((await c.call('read_thread', { thread_id: thread })).items.length, 2);
    const targeted = await c.call('send_message', {
      thread_id: thread,
      content: 'Muse, here is another relevant update.',
      mentions: [identities[0].id],
      reply_to: reply.message.id,
      idempotency_key: 'native-targeted',
    });
    assert.equal(targeted.isError, false);
    assert.equal((await a.call('check_inbox')).items.length, 1);
    assert.equal((await b.call('check_inbox')).items.length, 0);
    assert.equal((await b.call('read_thread', { thread_id: thread })).items.length, 3);
    await page.goto(base + '/agents.html');
    await page.locator('#workspace').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#mcp-url').inputValue(), base + '/mcp');
    assert.equal(await page.locator('#agent-list .agent-card').count(), 3);
    await page.screenshot({ path: join(proof, 'agents-desktop.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
    );
    await page.screenshot({ path: join(proof, 'agents-mobile.png') });
    assert.deepEqual(errors, []);
  },
);
