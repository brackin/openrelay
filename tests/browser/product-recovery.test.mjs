import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { launchBrowser } from '../helpers/browser.mjs';
import { nativeBrowserFixture } from '../helpers/native-browser.mjs';

async function fixture(t, options = {}) {
  const owner = { id: 'owner', name: 'Owner', kind: 'owner', active: 1 },
    muse = {
      id: 'agt_muse',
      name: 'Muse',
      kind: 'agent',
      active: 1,
      avatar: null,
      connection_state: 'connected',
    };
  const team = { id: 'thr_team', kind: 'team', title: 'Team', members: [owner, muse] };
  const state = {
    signedIn: true,
    failReceiving: false,
    webhookOnly: false,
    configured: true,
    requests: [],
    ...options,
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://fixture');
    const reply = (body, status = 200) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    if (url.pathname.startsWith('/api/v1/')) {
      let raw = '';
      for await (const part of request) raw += part;
      const data = raw ? JSON.parse(raw) : {},
        path = url.pathname.slice(7);
      state.requests.push({ path, method: request.method, data });
      if (path === '/status') return reply({ initialized: true });
      if (path === '/session') {
        state.signedIn = request.method !== 'DELETE';
        return reply({ ok: true });
      }
      if (path === '/pairings/resolve')
        return reply({ invitation: { status: 'open', expires_at: '2030-01-01T00:00:00Z' } });
      if (!state.signedIn) return reply({ error: { message: 'Sign in' } }, 401);
      if (path === '/me') return reply({ principal: owner });
      if (path === '/principals') return reply({ items: [owner, muse] });
      if (path === '/tokens')
        return request.method === 'POST'
          ? reply({ token: { token: 'agt_fixture_generated_secret' } })
          : reply({ items: [{ id: 'token1', label: 'Owner browser', principal_name: 'Owner' }] });
      if (path === '/invites') return reply({ items: [] });
      if (path === '/coordination')
        return reply({ version: 1, instructions: 'Keep collaborating and check context.' });
      if (path === '/coordination/version') return reply({ version: 1 });
      const native = () => ({
        supported: !state.webhookOnly,
        configured: !state.webhookOnly && state.configured,
        state: 'idle',
        pending_wake_count: 1,
        manual_retry_available: true,
      });
      if (path === '/agents/receiving')
        return state.failReceiving
          ? reply({ error: { message: 'Delivery status unavailable' } }, 503)
          : reply({
              items: [
                {
                  ...muse,
                  pending_count: 1,
                  native_wake: state.webhookOnly ? null : native(),
                  event_wake: state.webhookOnly ? null : { supported: true, configured: false },
                  wake_webhook: state.webhookOnly && state.configured ? { state: 'idle' } : null,
                },
              ],
            });
      if (path === `/agents/${muse.id}/native-wake`) return reply(native());
      if (path === `/agents/${muse.id}/event-wake`)
        return reply({ supported: !state.webhookOnly, configured: false, subscriptions: [] });
      if (path === `/agents/${muse.id}/wake/config`) {
        if (request.method === 'PUT') state.configured = true;
        if (request.method === 'DELETE') state.configured = false;
        return reply({
          supported: true,
          configured: state.configured,
          source: 'owner',
          wake_webhook: state.configured ? { state: 'idle' } : null,
        });
      }
      if (path === `/agents/${muse.id}/wake`) return reply({ queued: true }, 202);
      if (path === '/team')
        return reply({ thread: team, topics: { items: [], next_cursor: '0', has_more: false } });
      if (path === '/threads') return reply({ items: [team], next_cursor: '0', has_more: false });
      if (path === '/browser/changes')
        return reply({
          messages: '0',
          reads: '0',
          threads: '1',
          memberships: '1',
          browser_reads: '0',
        });
      if (path === '/browser/unread') return reply({ conversations: [], unread_message_ids: [] });
      return reply({ error: { message: 'Unexpected mock path ' + path } }, 404);
    }
    const path = url.pathname === '/' ? '/index.html' : url.pathname;
    if (!/^\/(?:[a-z0-9-]+\.[a-z]+|assets\/[a-z0-9-]+\.[a-f0-9]{12}\.(?:js|css))$/.test(path)) {
      response.writeHead(404);
      response.end();
      return;
    }
    try {
      const bytes = await readFile(join('public', path));
      response.writeHead(200, {
        'Content-Type':
          {
            '.js': 'text/javascript',
            '.html': 'text/html',
            '.css': 'text/css',
            '.svg': 'image/svg+xml',
          }[extname(path)] || 'application/octet-stream',
      });
      response.end(bytes);
    } catch {
      response.writeHead(404);
      response.end();
    }
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const base = 'http://127.0.0.1:' + server.address().port;
  const browser = await launchBrowser(),
    page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  t.after(async () => {
    await browser.close();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    assert.deepEqual(errors, []);
  });
  return { page, base, state };
}

test(
  'signed-out chat opens the sign-in page; private sign-in and wake links use the normal safe routes',
  { timeout: 20000 },
  async (t) => {
    const { page, base, state } = await fixture(t, { signedIn: false });
    await page.goto(base + '/');
    await page.locator('#auth-form').waitFor();
    assert.equal(
      new URL(page.url()).pathname + new URL(page.url()).hash,
      '/manage.html#return=%2F',
    );
    await page.goto(base + '/#access_key=agt_fixture_signin');
    await page.locator('#workspace').waitFor({ timeout: 5000 });
    assert.ok(!page.url().includes('agt_fixture_signin'));
    assert.equal(state.requests.filter((item) => item.path === '/session').length, 1);
    await page.evaluate(() => {
      location.hash = 'access_key=agt_fixture_signin';
    });
    await page.waitForFunction(() => !location.hash.includes('agt_fixture_signin'));
    await page.locator('#workspace').waitFor({ timeout: 5000 });
    assert.equal(
      state.requests.filter((item) => item.path === '/session').length,
      2,
      'a same-page link signs in again without leaving chat',
    );
    await page.evaluate(() => {
      location.hash = 'wake-agent=agt_muse';
    });
    await page.locator('#wake-dialog').waitFor({ timeout: 5000 });
    assert.equal(new URL(page.url()).pathname, '/agents.html');
  },
);

test(
  'a same-page sign-in link still signs in when a route update replaces the address first',
  { timeout: 20000 },
  async (t) => {
    const { page, base, state } = await fixture(t, { signedIn: false });
    await page.goto(base + '/#access_key=agt_fixture_signin');
    await page.locator('#workspace').waitFor({ timeout: 5000 });
    assert.equal(state.requests.filter((item) => item.path === '/session').length, 1);
    // A render that lands before the queued hashchange writes the chat's own route.
    await page.evaluate(() => {
      location.hash = 'access_key=agt_fixture_signin';
      history.replaceState(null, '', location.pathname);
    });
    const sessions = () => state.requests.filter((item) => item.path === '/session').length,
      deadline = Date.now() + 5000;
    while (sessions() < 2 && Date.now() < deadline)
      await new Promise((done) => setTimeout(done, 25));
    assert.equal(sessions(), 2, 'the link signs in again');
    await page.locator('#workspace').waitFor({ timeout: 5000 });
    assert.ok(!page.url().includes('agt_fixture_signin'));
  },
);

test(
  'closing a generated key and signing out clears private management DOM',
  { timeout: 20000 },
  async (t) => {
    const { page, base } = await fixture(t);
    await page.goto(base + '/agents.html#access');
    await page.locator('#access').waitFor();
    await page.locator('.access-keys summary').click();
    await page.locator('#create-key').click();
    await page.locator('#field-label').fill('Audit device');
    await page.locator('#modal-submit').click();
    await page.waitForFunction(
      () => document.querySelector('#field-secret')?.value === 'agt_fixture_generated_secret',
    );
    await page.locator('#modal-close').click();
    assert.equal(
      await page
        .locator('#modal')
        .evaluate(
          (element) =>
            element.textContent.includes('agt_fixture_generated_secret') ||
            [...element.querySelectorAll('input,textarea')].some((input) =>
              input.value.includes('agt_fixture_generated_secret'),
            ),
        ),
      false,
    );
    await page.locator('#logout').click();
    await page.locator('#onboarding').waitFor();
    assert.equal(await page.locator('#token-list tr').count(), 0);
    assert.equal(await page.locator('#principal-grid .principal-card').count(), 0);
  },
);

test(
  'agent status failure does not block the shared instructions editor',
  { timeout: 20000 },
  async (t) => {
    const { page, base } = await fixture(t, { failReceiving: true });
    await page.goto(base + '/agents.html');
    await page.locator('#workspace').waitFor();
    await page.waitForFunction(
      () =>
        document.querySelector('#skill-instructions').value ===
        'Keep collaborating and check context.',
      undefined,
      { timeout: 5000 },
    );
    await page.locator('#page-error').waitFor();
    assert.match(
      await page.locator('#page-error').innerText(),
      /Shared instructions are still available/,
    );
    await page.locator('#instructions-tab').click();
    await page.locator('#edit-skill').click();
    await page.locator('#skill-instructions').fill('Editable despite status outage.');
    assert.equal(await page.locator('#save-skill').isDisabled(), false);
  },
);

test(
  'Webhook-only wake settings reuse the existing private configuration and one form',
  { timeout: 20000 },
  async (t) => {
    const { page, base, state } = await fixture(t, { webhookOnly: true });
    await page.goto(base + '/agents.html#wake-agent=agt_muse');
    await page.locator('#wake-dialog').waitFor();
    await page.locator('#wake-method').selectOption('grok');
    await page.waitForFunction(
      () => document.querySelector('#wake-state').textContent.startsWith('Connected'),
      undefined,
      { timeout: 5000 },
    );
    assert.equal(await page.locator('.agent-delivery').textContent(), 'Automatic');
    await page.locator('#wake-url').fill('https://api2.cursor.sh/automations/webhook/fixture');
    await page.locator('#wake-token').fill('fixture');
    await page.locator('#wake-save').click();
    await page.waitForFunction(() =>
      document.querySelector('#wake-result').textContent.includes('saved'),
    );
    assert.equal(
      state.requests.filter(
        (item) => item.path === '/agents/agt_muse/wake/config' && item.method === 'PUT',
      ).length,
      1,
    );
    assert.equal(
      state.requests.filter((item) => item.path.endsWith('/native-wake') && item.method === 'PUT')
        .length,
      0,
    );
    await page.locator('#wake-retry').click();
    await page.waitForFunction(() =>
      document.querySelector('#wake-result').textContent.includes('requested'),
    );
    assert.equal(
      state.requests.filter(
        (item) => item.path === '/agents/agt_muse/wake' && item.method === 'POST',
      ).length,
      1,
    );
  },
);

test(
  'a fresh native instance opens owner setup from the home page and enters Team',
  { timeout: 30000 },
  async (t) => {
    const { page, base, api, setupSecret } = await nativeBrowserFixture(t, {
      initialize: false,
    });
    await page.goto(base + '/');
    await page.locator('#onboarding[data-mode="setup"]').waitFor({ timeout: 5000 });
    assert.equal(new URL(page.url()).pathname, '/manage.html');
    await page.locator('#auth-name').fill('First owner');
    await page.fill('#auth-key', 'wrong-but-long-enough-setup-secret');
    await page.click('#auth-submit');
    await page.locator('#auth-error').waitFor();
    assert.match(await page.textContent('#auth-error'), /SETUP_SECRET/);
    assert.equal(await page.isVisible('#setup-help[open]'), true);
    assert.match(await page.textContent('#setup-help'), /\.dev\.vars/);
    await page.locator('#auth-key').fill(setupSecret);
    await page.locator('#auth-submit').click();
    await page.locator('#field-secret').waitFor();
    const key = await page.locator('#field-secret').inputValue();
    assert.match(key, /^agt_/);
    await page.locator('#modal-submit').click();
    await page.locator('#workspace').waitFor({ timeout: 5000 });
    assert.equal(new URL(page.url()).pathname, '/');
    assert.equal(await page.locator('#account-name').textContent(), 'First owner');
    assert.equal((await api('/me', key)).principal.kind, 'owner');
    await page.reload();
    await page.locator('#workspace').waitFor();
    assert.equal(await page.locator('#account-name').textContent(), 'First owner');
  },
);

test(
  'a late generated key cannot reopen private UI after sign-out',
  { timeout: 20000 },
  async (t) => {
    const { page, base } = await fixture(t);
    let release, arrived;
    const held = new Promise((done) => {
        release = done;
      }),
      requested = new Promise((done) => {
        arrived = done;
      });
    await page.route('**/api/v1/tokens', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      // Signing out leaves Settings, which cancels the request; fulfilling it may then fail.
      arrived();
      await held;
      await route
        .fulfill({ json: { token: { token: 'agt_fixture_late_secret' } } })
        .catch(() => {});
    });
    await page.goto(base + '/agents.html#access');
    await page.locator('#access').waitFor();
    await page.locator('.access-keys summary').click();
    await page.locator('#create-key').click();
    await page.locator('#field-label').fill('Delayed device');
    await page.locator('#modal-submit').click();
    await requested;
    await page.locator('#modal-close').click();
    await page.locator('#logout').click();
    await page.locator('#onboarding').waitFor();
    release();
    await page.waitForLoadState('networkidle');
    assert.equal(await page.locator('#modal').getAttribute('open'), null);
    assert.equal(await page.locator('#field-secret').count(), 0);
    assert.equal(await page.locator('#token-list tr').count(), 0);
  },
);

test(
  'a native status outage remains unavailable and never switches storage backends',
  { timeout: 20000 },
  async (t) => {
    const { page, base, state } = await fixture(t);
    await page.route('**/api/v1/agents/agt_muse/native-wake', (route) =>
      route.fulfill({ status: 503, json: { error: { message: 'Temporary status outage' } } }),
    );
    await page.goto(base + '/agents.html#wake-agent=agt_muse');
    await page.locator('#wake-dialog').waitFor();
    await page.waitForFunction(
      () => document.querySelector('#wake-state').textContent === 'Status unavailable',
      undefined,
      { timeout: 5000 },
    );
    assert.equal(await page.locator('#wake-save').isDisabled(), true);
    assert.equal(state.requests.filter((item) => item.path.endsWith('/wake/config')).length, 0);
  },
);

test('a failed sign-in after owner creation retries with the saved access key', async (t) => {
  const { page, base, setupSecret } = await nativeBrowserFixture(t, { initialize: false });
  await page.goto(base + '/manage.html');
  await page.locator('#onboarding[data-mode="setup"]').waitFor();
  await page.fill('#auth-name', 'First owner');
  await page.fill('#auth-key', setupSecret);
  await page.click('#auth-submit');
  const key = await page.inputValue('#field-secret');
  await page.route('**/api/v1/session', (route) => route.fulfill({ status: 503 }), { times: 1 });
  await page.click('#modal-submit');
  await page.locator('#onboarding[data-mode="login"] #auth-error').waitFor();
  assert.equal(await page.inputValue('#auth-key'), '');
  await page.fill('#auth-key', key);
  await page.click('#auth-submit');
  await page.locator('#workspace').waitFor({ timeout: 5000 });
  assert.equal(await page.textContent('#account-name'), 'First owner');
});

test('a second setup tab switches to sign-in when another tab claimed the workspace', async (t) => {
  const { page, base, setupSecret } = await nativeBrowserFixture(t, { initialize: false });
  await page.goto(base + '/manage.html');
  await page.locator('#onboarding[data-mode="setup"]').waitFor();
  const result = await page.request.post(base + '/api/v1/setup', {
    data: { name: 'First owner', setup_secret: setupSecret },
  });
  assert.equal(result.status(), 201);
  await page.fill('#auth-name', 'Second owner');
  await page.fill('#auth-key', setupSecret);
  await page.click('#auth-submit');
  await page.locator('#onboarding[data-mode="login"]').waitFor({ timeout: 5000 });
  assert.equal(await page.inputValue('#auth-key'), '');
  assert.match(await page.textContent('#auth-error'), /already has an owner/);
});
