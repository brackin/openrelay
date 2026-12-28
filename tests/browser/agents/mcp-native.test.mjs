import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture } from '../../helpers/native-browser.mjs';
import { captureProof, assertNoHorizontalOverflow } from '../../helpers/browser.mjs';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

test(
  'native HTTP: official OAuth clients approve separate identities in browser and collaborate through MCP',
  { timeout: 90000 },
  async (t) => {
    const clients = [];
    t.after(() => Promise.allSettled(clients.map((client) => client.close())));
    const { page, base, api, setupSecret } = await nativeBrowserFixture(t, {
      initialize: false,
      pageOptions: {},
    });
    const owner = await api('/setup', null, { name: 'Fixture owner', setup_secret: setupSecret });
    const names = ['Fixture Muse', 'Fixture Grok Bot', 'Fixture Claude'];
    const identities = [];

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
        assert.match(await page.innerText('#auth-description'), /owner.*review/);
        await page.locator('#auth-key').fill(owner.access_key);
        await page.locator('#auth-submit').click();
      }
      await page.locator('#consent').waitFor({ state: 'visible' });
      assert.equal(await page.locator('#approve').isDisabled(), true);
      assert.equal(await page.locator('#app-name').innerText(), names[index]);
      assert.equal(await page.innerText('#callback-host'), new URL(base).host);
      assert.equal(await page.innerText('#workspace-host'), new URL(base).host);
      assert.match(
        await page.innerText('#loopback-notice'),
        /Automatic replies need separate setup/,
      );
      assert.match(await page.innerText('.access-details'), /private guidance/);
      if (index === 0) {
        assert.equal(await page.isVisible('#agent-select'), false);
        assert.equal(await page.isVisible('#agent-name'), true);
        assert.equal(await page.isVisible('#new-agent-profile'), false);
        await page.fill('#agent-name', '   ');
        assert.equal(await page.isDisabled('#approve'), true);
        await page.fill('#agent-name', names[index]);
        assert.equal(await page.isEnabled('#approve'), true);
        const roster = await api('/principals', owner.access_key);
        assert.equal(
          roster.items.some((person) => person.kind === 'agent'),
          false,
        );
      } else if (identities[index]) {
        assert.equal(await page.inputValue('#agent-select'), '');
        assert.equal(await page.isVisible('#agent-name'), false);
        await page.locator('#agent-select').selectOption(identities[index].id);
        assert.equal(await page.locator('#new-agent-icons').isHidden(), true);
        assert.match(await page.innerText('#selected-agent-note'), /existing conversations/);
        assert.equal(await page.isVisible('#agent-help'), false);
      } else {
        await page.setViewportSize({ width: 320, height: 740 });
        await page.selectOption('#agent-select', '__new__');
        await page.fill('#agent-name', 'Grok Bot');
        const picker = page.locator('#new-agent-icons');
        assert.equal(await page.isVisible('#new-agent-profile'), true);
        assert.equal(await picker.locator('button').count(), 2);
        assert.equal(
          await picker.locator('[aria-pressed="true"] img').getAttribute('src'),
          '/avatars/grok.svg',
        );
        await picker.getByRole('button', { name: 'Initials icon' }).click();
        await assertNoHorizontalOverflow(page);
      }
      if (index === 0) {
        await captureProof(page, 'mcp/consent-desktop.png');
        for (const width of [320, 390]) {
          await page.setViewportSize({ width, height: 844 });
          await assertNoHorizontalOverflow(page);
          const button = await page.locator('#approve').boundingBox();
          assert.ok(button.height >= 44);
          if (width === 390)
            assert.ok(button.y + button.height < 844, 'the first decision fits on a phone');
        }
        await captureProof(page, 'mcp/consent-mobile.png');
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
        const roster = await api('/principals', owner.access_key);
        const name = index === 0 ? names[index] : 'Grok Bot';
        identities[index] = roster.items.find((person) => person.name === name);
        if (index !== 0) assert.equal(identities[index].avatar, null);
        await page.setViewportSize({ width: 1280, height: 800 });
      }
      assert.equal(loaded.me.id, identities[index].id);
      assert.ok(loaded.coordination.instructions);
      return { client, call };
    }
    const a = await connect(0);
    identities.push((await api('/pairings', owner.access_key, { name: names[1] })).principal);
    const b = await connect(1);
    const c = await connect(2);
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
    await captureProof(page, 'mcp/agents-desktop.png');
    await page.setViewportSize({ width: 390, height: 844 });
    await assertNoHorizontalOverflow(page);
    await captureProof(page, 'mcp/agents-mobile.png');
  },
);
