import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { launchBrowser, proofDirectory } from '../helpers/browser.mjs';

async function fixture(t) {
  const mutations = [],
    requests = [],
    people = [
      {
        id: 'muse',
        name: 'Muse',
        kind: 'agent',
        active: 1,
        avatar: null,
        connection_state: 'connected',
      },
      {
        id: 'work',
        name: 'Research partner',
        kind: 'agent',
        active: 1,
        avatar: null,
        connection_state: 'connected',
      },
    ];
  const native = new Map(
    people.map((p) => [
      p.id,
      {
        supported: true,
        configured: false,
        state: 'waiting_for_connection',
        pending_wake_count: 2,
        manual_retry_available: false,
      },
    ]),
  );
  const events = new Map(
    people.map((p) => [
      p.id,
      {
        supported: true,
        configured: false,
        active_subscriptions: 0,
        subscriptions: [],
        pending_count: 2,
      },
    ]),
  );
  let principal = { id: 'owner', kind: 'owner', name: 'Fixture owner' },
    failSave = false;
  const policy = {
    version: 4,
    instructions: 'Collaborate using the shared inbox.',
    updated_at: '2026-11-18T12:00:00Z',
  };
  const server = createServer(async (request, response) => {
    const pathname = new URL(request.url, 'http://fixture.test').pathname;
    requests.push({ path: pathname, method: request.method });
    if (pathname.startsWith('/api/v1/')) {
      let body = '';
      for await (const chunk of request) body += chunk;
      const data = body ? JSON.parse(body) : {};
      const finish = (value, status = 200) => {
        response.writeHead(status, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(value));
      };
      if (request.method !== 'GET')
        mutations.push({ path: pathname, method: request.method, data });
      if (pathname === '/api/v1/me') return finish({ principal });
      if (pathname === '/api/v1/principals') return finish({ items: people });
      if (pathname === '/api/v1/coordination') return finish(policy);
      if (pathname === '/api/v1/coordination/version') return finish({ version: policy.version });
      if (pathname === '/api/v1/agents/receiving')
        return finish({
          items: people.map((p) => ({
            ...p,
            pending_count: 2,
            native_wake: native.get(p.id),
            event_wake: events.get(p.id),
          })),
        });
      if (/^\/api\/v1\/agents\/(muse|work)\/wake\/config$/.test(pathname))
        return finish({ supported: false, configured: false, wake_webhook: null });
      const wake = /^\/api\/v1\/agents\/(muse|work)\/(native-wake|event-wake)(\/retry)?$/.exec(
        pathname,
      );
      if (wake) {
        const [, id, kind, retry] = wake,
          source = kind === 'native-wake' ? native : events;
        let current = source.get(id);
        if (principal.kind !== 'owner') return finish({ error: { message: 'Owner only.' } }, 403);
        if (request.method === 'PUT') {
          if (failSave) return finish({ error: { message: 'Fixture connection rejected.' } }, 400);
          assert.equal(kind, 'native-wake');
          assert.ok(['grokbot', 'claude'].includes(data.provider));
          current = {
            ...current,
            provider: data.provider,
            configured: true,
            state: 'queued',
            manual_retry_available: false,
          };
        } else if (request.method === 'DELETE') {
          if (kind === 'native-wake')
            current = {
              ...current,
              configured: false,
              state: 'waiting_for_connection',
              manual_retry_available: false,
            };
          else {
            const remaining = current.subscriptions.filter((s) => s.id !== data.subscription_id);
            const active = remaining.filter(
              (s) =>
                s.active !== false &&
                !['expired', 'revoked', 'disabled', 'disconnected'].includes(s.state),
            );
            current = {
              ...current,
              subscriptions: remaining,
              configured: active.length > 0,
              active_subscriptions: active.length,
            };
          }
        } else if (retry && request.method === 'POST') {
          if (kind === 'native-wake')
            current = {
              ...current,
              state: 'queued',
              stalled: false,
              manual_retry_available: false,
            };
          else
            current = {
              ...current,
              subscriptions: current.subscriptions.map((s) =>
                s.id === data.subscription_id ? { ...s, state: 'queued', stalled: false } : s,
              ),
            };
        }
        source.set(id, current);
        return finish(current);
      }
      return finish({ error: { message: 'Unexpected fixture route.' } }, 404);
    }
    const files = {
      '/agents.html': 'text/html',
      '/agents.js': 'text/javascript',
      '/api-client.js': 'text/javascript',
      '/agents.css': 'text/css',
      '/design-system.css': 'text/css',
      '/icon.svg': 'image/svg+xml',
    };
    if (/^\/assets\/[a-z0-9-]+\.[a-f0-9]{12}\.(?:js|css)$/.test(pathname))
      files[pathname] = pathname.endsWith('.js') ? 'text/javascript' : 'text/css';
    if (!files[pathname]) {
      response.writeHead(404);
      return response.end();
    }
    response.writeHead(200, { 'Content-Type': files[pathname] });
    response.end(await readFile(resolve('public', pathname.slice(1))));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const browser = await launchBrowser();
  t.after(async () => {
    await browser.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const origin = 'http://127.0.0.1:' + server.address().port;
  async function open(id = 'muse') {
    if (await page.locator('#agent-dialog').isVisible())
      await page.locator('#agent-detail-close').click();
    await page.locator(`[data-agent-id="${id}"][data-agent-action="details"]`).click();
    await page.locator('#agent-profile-form').waitFor();
    await page.locator('#agent-detail-wake').click();
    await page.waitForFunction(() => !document.querySelector('#wake-refresh').disabled);
  }
  return {
    page,
    origin,
    native,
    events,
    mutations,
    requests,
    errors,
    open,
    async start() {
      await page.goto(origin + '/agents.html');
      await page.locator('#workspace').waitFor({ state: 'visible' });
      await page.locator('.agent-card').first().waitFor();
    },
    setPrincipal(value) {
      principal = value;
    },
    setFailSave(value) {
      failSave = value;
    },
  };
}

test(
  'wake settings separate host capabilities, keep credentials private, and request checks only explicitly',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await f.start();
    assert.equal(
      await page.locator('[data-agent-action="details"]').count(),
      2,
      'all connected identities offer settings, independent of name',
    );
    assert.equal(f.mutations.length, 0);
    await f.open();
    assert.equal(await page.locator('#wake-method').inputValue(), 'events');
    assert.equal(await page.locator('#wake-events-state').innerText(), 'Not connected');
    const instructions = await page.locator('#wake-events-instructions').inputValue();
    assert.ok(instructions.includes(f.origin + '/mcp'));
    assert.match(instructions, /inbox\.ready/);
    assert.match(instructions, /attention_only:true/);
    assert.match(instructions, /me.id is exactly "muse" and me.name is "Muse"/);
    assert.match(instructions, /stop without subscribing or processing messages/);
    assert.match(
      await page.locator('#wake-grok-instructions').inputValue(),
      /me.id is exactly "muse" and me.name is "Muse"/,
    );
    assert.match(
      await page.locator('#wake-dialog').innerText(),
      /Without a configured wake-up connection, messages wait/,
    );
    assert.equal(f.mutations.length, 0, 'opening settings cannot trigger a model run');
    await page.locator('#wake-method').selectOption('grok');
    assert.equal(await page.locator('#wake-retry').isDisabled(), true);
    await page.locator('#wake-url').fill('https://api2.cursor.sh/automations/webhook/fixture');
    await page.locator('#wake-token').fill('fixture-secret-only');
    await page.locator('#wake-save').click();
    await page.waitForFunction(() =>
      document.querySelector('#wake-result').textContent.startsWith('Connection saved'),
    );
    assert.equal(await page.locator('#wake-token').inputValue(), '');
    assert.equal(await page.locator('#wake-url').inputValue(), '');
    assert.equal(
      await page.locator('#wake-retry').isDisabled(),
      true,
      'queued wake-ups cannot be requested again',
    );
    assert.match(await page.locator('#wake-state').innerText(), /Inbox check queued/);
    assert.equal(f.mutations.length, 1);
    assert.equal(f.mutations[0].method, 'PUT');
    assert.equal(f.mutations[0].data.token, 'fixture-secret-only');
    assert.ok(!(await page.locator('body').innerText()).includes('fixture-secret-only'));
    f.native.set('muse', {
      ...f.native.get('muse'),
      state: 'accepted',
      manual_retry_available: true,
    });
    await page.locator('#wake-refresh').click();
    await page.waitForFunction(() => !document.querySelector('#wake-refresh').disabled);
    await page.locator('#wake-retry').click();
    await page.waitForFunction(() =>
      document.querySelector('#wake-result').textContent.startsWith('Inbox check requested'),
    );
    assert.equal(await page.locator('#wake-retry').isDisabled(), true);
    assert.equal(f.mutations.at(-1).path, '/api/v1/agents/muse/native-wake/retry');
    f.native.set('muse', {
      ...f.native.get('muse'),
      state: 'accepted',
      pending_wake_count: 0,
      manual_retry_available: false,
    });
    await page.locator('#wake-refresh').click();
    await page.waitForFunction(() => !document.querySelector('#wake-refresh').disabled);
    assert.equal(
      await page.locator('#wake-state').innerText(),
      'Connected',
      'ACKed messages must not look stuck',
    );
    assert.equal(await page.locator('#wake-retry').isDisabled(), true);
    await page.locator('#wake-remove').click();
    await page.waitForFunction(() => document.querySelector('#wake-remove').hidden);
    assert.match(await page.locator('#wake-state').innerText(), /^Not connected/);
    f.setFailSave(true);
    await page.locator('#wake-url').fill('https://api2.cursor.sh/automations/webhook/rejected');
    await page.locator('#wake-token').fill('fixture-rejected-secret');
    await page.locator('#wake-save').click();
    await page.locator('#wake-error').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#wake-token').inputValue(), '');
    assert.equal(await page.locator('#wake-url').inputValue(), '');
    await page.locator('#wake-token').fill('clear-on-close');
    await page.locator('#wake-close').click();
    await page.locator('#wake-dialog').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#wake-token').inputValue(), '');
    await f.open('work');
    f.native.set('work', { supported: false, configured: false });
    f.events.set('work', { supported: false, configured: false, subscriptions: [] });
    await page.locator('#wake-refresh').click();
    await page.waitForFunction(() => !document.querySelector('#wake-refresh').disabled);
    assert.equal(
      await page.locator('#wake-events-state').innerText(),
      'Unavailable on this server',
    );
    assert.equal(await page.locator('#copy-wake-events').isDisabled(), true);
    await page.locator('#wake-method').selectOption('grok');
    assert.equal(await page.locator('#wake-save').isDisabled(), true);
    assert.equal(await page.locator('#copy-wake-grok').isDisabled(), true);
    assert.deepEqual(f.errors, []);
  },
);

test(
  'event subscription controls show real state and preserve other wake connections',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    f.native.set('work', {
      ...f.native.get('work'),
      configured: true,
      state: 'idle',
      pending_wake_count: 0,
    });
    f.events.set('work', {
      supported: true,
      configured: true,
      active_subscriptions: 2,
      pending_count: 2,
      subscriptions: [
        {
          id: 'sub_fixture',
          state: 'accepted',
          pending_count: 2,
          stalled: false,
          expires_at: '2026-11-19T12:00:00Z',
          last_accepted_at: '2026-11-18T12:00:00Z',
        },
        {
          id: 'sub_other',
          state: 'idle',
          pending_count: 0,
          stalled: false,
          expires_at: '2026-11-19T12:00:00Z',
        },
        {
          id: 'sub_expired',
          state: 'expired',
          active: false,
          pending_count: 2,
          stalled: false,
          expires_at: '2026-11-17T12:00:00Z',
        },
      ],
    });
    await f.start();
    await f.open('work');
    assert.match(
      await page.locator('#wake-events-instructions').inputValue(),
      /me.id is exactly "work" and me.name is "Research partner"/,
    );
    assert.match(
      await page.locator('#wake-events-state').innerText(),
      /Request accepted — waiting for agent/,
      'an expired sibling must not obscure the active connection state',
    );
    assert.equal(
      await page
        .locator('[data-subscription="sub_expired"] [data-wake-action="retry"]')
        .isDisabled(),
      true,
    );
    assert.equal(
      await page
        .locator('[data-subscription="sub_fixture"] [data-wake-action="retry"]')
        .isDisabled(),
      false,
    );
    assert.equal(f.mutations.length, 0);
    f.events.get('work').subscriptions[0].stalled = true;
    await page.locator('#wake-refresh').click();
    await page.waitForFunction(() => !document.querySelector('#wake-refresh').disabled);
    assert.match(await page.locator('#wake-events-state').innerText(), /Needs attention/);
    await page.locator('[data-subscription="sub_fixture"] [data-wake-action="retry"]').click();
    await page.waitForFunction(() =>
      document.querySelector('#wake-result').textContent.startsWith('Inbox check requested'),
    );
    assert.deepEqual(f.mutations.at(-1), {
      path: '/api/v1/agents/work/event-wake/retry',
      method: 'POST',
      data: { subscription_id: 'sub_fixture' },
    });
    assert.equal(
      await page
        .locator('[data-subscription="sub_fixture"] [data-wake-action="retry"]')
        .isDisabled(),
      true,
      'retry action cannot repeat a queued event',
    );
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
    );
    assert.equal(
      await page.locator('#wake-dialog').evaluate((el) => el.scrollWidth > el.clientWidth),
      false,
    );
    const proof = proofDirectory('wake');
    await mkdir(proof, { recursive: true });
    await page.screenshot({ path: join(proof, 'wake-mobile.png') });
    await page.locator('[data-subscription="sub_fixture"] [data-wake-action="disconnect"]').click();
    await page.waitForFunction(
      () => document.querySelector('#wake-subscriptions').children.length === 2,
    );
    assert.equal(
      f.native.get('work').configured,
      true,
      'disconnecting MCP Events must not replace or remove Grok',
    );
    assert.equal(f.events.get('work').configured, true);
    assert.deepEqual(
      f.events.get('work').subscriptions.map((s) => s.id),
      ['sub_other', 'sub_expired'],
    );
    assert.equal(f.mutations.length, 2);
    assert.deepEqual(f.errors, []);
  },
);

test(
  'non-owner settings remain read-only without wake controls or background mutations',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    f.setPrincipal({ id: 'agent', kind: 'agent', name: 'Agent' });
    await f.page.goto(f.origin + '/agents.html');
    await f.page.locator('#workspace').waitFor({ state: 'visible' });
    assert.equal(await f.page.locator('#agents-section').isHidden(), true);
    assert.equal(await f.page.locator('[data-agent-action="details"]').count(), 0);
    assert.equal(await f.page.locator('#wake-dialog').isHidden(), true);
    assert.equal(await f.page.locator('#skill-instructions').getAttribute('readonly'), '');
    assert.ok(!f.requests.some((r) => /wake|agents\/receiving/.test(r.path)));
    assert.equal(f.mutations.length, 0);
    assert.deepEqual(f.errors, []);
  },
);

test(
  'a Claude routine connection asks for its Fire URL and token and saves provider claude',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await f.start();
    await f.open('work');
    await page.locator('#wake-method').selectOption('claude');
    assert.equal(await page.locator('#wake-grok-panel').isVisible(), true);
    assert.equal(await page.locator('#wake-events-panel').isVisible(), false);
    assert.match(
      await page.locator('#wake-routine-intro').innerText(),
      /claude\.ai\/code\/routines/,
    );
    assert.equal(await page.locator('#wake-url-label').innerText(), 'Routine Fire URL');
    assert.equal(await page.locator('#wake-token-label').innerText(), 'Routine API token');
    const prompt = await page.locator('#wake-grok-instructions').inputValue();
    assert.match(prompt, /Relay fires its API trigger/);
    assert.match(prompt, /me.id is exactly "work" and me.name is "Research partner"/);
    assert.match(prompt, /leave any repository attached to this routine unchanged/);
    await page.locator('#wake-method').selectOption('grok');
    assert.equal(await page.locator('#wake-url-label').innerText(), 'Routine webhook URL');
    assert.match(await page.locator('#wake-grok-instructions').inputValue(), /webhook fires/);
    await page.locator('#wake-method').selectOption('claude');
    await page
      .locator('#wake-url')
      .fill('https://api.anthropic.com/v1/claude_code/routines/trig_01FIXTURE/fire');
    await page.locator('#wake-token').fill('sk-ant-oat01-fixture-secret');
    await page.locator('#wake-save').click();
    await page.waitForFunction(() =>
      document.querySelector('#wake-result').textContent.startsWith('Connection saved'),
    );
    assert.equal(f.mutations.length, 1);
    assert.equal(f.mutations[0].data.provider, 'claude');
    assert.equal(await page.locator('#wake-token').inputValue(), '');
    assert.ok(!(await page.locator('body').innerText()).includes('sk-ant-oat01-fixture-secret'));
    await page.locator('#wake-close').click();
    await page
      .locator('#agent-dialog')
      .waitFor({ state: 'visible' })
      .catch(() => {});
    await f.open('work');
    assert.equal(
      await page.locator('#wake-method').inputValue(),
      'claude',
      'a saved Claude routine reopens on its own method',
    );
    assert.deepEqual(f.errors, []);
  },
);
