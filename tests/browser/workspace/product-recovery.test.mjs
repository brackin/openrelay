import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture } from '../../helpers/native-browser.mjs';

async function fixture(t, signedIn = true) {
  const f = await nativeBrowserFixture(t);
  if (signedIn) await f.signIn();
  const requests = [];
  f.page.on('request', (req) => {
    const url = new URL(req.url());
    if (url.pathname.startsWith('/api/v1/'))
      requests.push({ path: url.pathname.slice(7), method: req.method() });
  });
  return { ...f, requests };
}

test(
  'signed-out chat opens the sign-in page; private sign-in and wake links use the normal safe routes',
  { timeout: 20000 },
  async (t) => {
    const { page, base, requests, owner, muse } = await fixture(t, false);
    await page.goto(base + '/');
    await page.locator('#auth-form').waitFor();
    assert.equal(
      new URL(page.url()).pathname + new URL(page.url()).hash,
      '/manage.html#return=%2F',
    );
    await page.goto(base + '/#access_key=' + owner.access_key);
    await page.locator('#workspace').waitFor();
    assert.ok(!page.url().includes(owner.access_key));
    assert.equal(requests.filter((item) => item.path === '/session').length, 1);
    // A render can replace the address before the queued hashchange runs.
    for (const replace of [false, true]) {
      const next = page.waitForResponse('**/api/v1/session');
      await page.evaluate(
        ({ key, replace }) => {
          location.hash = 'access_key=' + key;
          if (replace) history.replaceState(null, '', location.pathname);
        },
        { key: owner.access_key, replace },
      );
      assert.ok((await next).ok());
      await page.waitForFunction(() => !location.hash.includes('access_key='));
      await page.locator('#workspace').waitFor({ timeout: 5000 });
      assert.equal(requests.filter((item) => item.path === '/session').length, replace ? 3 : 2);
    }
    await page.evaluate((id) => {
      location.hash = 'wake-agent=' + id;
    }, muse.principal.id);
    await page.locator('#wake-dialog').waitFor({ timeout: 5000 });
    assert.equal(new URL(page.url()).pathname, '/agents.html');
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
    const secret = await page.locator('#field-secret').inputValue();
    assert.ok(secret);
    await page.locator('#modal-close').click();
    assert.equal(
      await page
        .locator('#modal')
        .evaluate(
          (element, secret) =>
            element.textContent.includes(secret) ||
            [...element.querySelectorAll('input,textarea')].some((input) =>
              input.value.includes(secret),
            ),
          secret,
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
    const { page, base, api, owner } = await fixture(t);
    const { instructions } = await api('/coordination', owner.access_key);
    await page.route('**/api/v1/agents/receiving', (route) =>
      route.fulfill({ status: 503, json: { error: { message: 'Delivery status unavailable' } } }),
    );
    await page.goto(base + '/agents.html');
    await page.locator('#workspace').waitFor();
    await page.waitForFunction(
      (text) => document.querySelector('#skill-instructions').value === text,
      instructions,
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
    const { page, base, requests, muse } = await fixture(t);
    const agent = '/agents/' + muse.principal.id;
    // Simulate an older host. Keep all wake requests in this browser.
    await page.route('**/api/v1/agents/receiving', async (route) => {
      const data = await (await route.fetch()).json();
      const person = data.items.find((item) => item.id === muse.principal.id);
      await route.fulfill({
        json: {
          items: [
            {
              ...person,
              pending_count: 1,
              native_wake: null,
              event_wake: null,
              wake_webhook: { state: 'idle' },
            },
          ],
        },
      });
    });
    await page.route('**/api/v1' + agent + '/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/wake/config'))
        return route.fulfill({
          json: {
            supported: true,
            configured: true,
            source: 'owner',
            wake_webhook: { state: 'idle' },
          },
        });
      if (path.endsWith('/wake')) return route.fulfill({ status: 202, json: { queued: true } });
      return route.fulfill({ json: { supported: false, configured: false, subscriptions: [] } });
    });
    await page.goto(base + '/agents.html#wake-agent=' + muse.principal.id);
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
      requests.filter((item) => item.path === agent + '/wake/config' && item.method === 'PUT')
        .length,
      1,
    );
    assert.equal(
      requests.filter((item) => item.path.endsWith('/native-wake') && item.method === 'PUT').length,
      0,
    );
    await page.locator('#wake-retry').click();
    await page.waitForFunction(() =>
      document.querySelector('#wake-result').textContent.includes('requested'),
    );
    assert.equal(
      requests.filter((item) => item.path === agent + '/wake' && item.method === 'POST').length,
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
    const { promise: held, resolve: release } = Promise.withResolvers();
    const { promise: requested, resolve: arrived } = Promise.withResolvers();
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
    await page.locator('#auth-form').waitFor();
    assert.equal(await page.locator('#modal').getAttribute('open'), null);
    assert.equal(await page.locator('#field-secret').count(), 0);
    assert.equal(await page.locator('#token-list tr').count(), 0);
  },
);

test(
  'a native status outage remains unavailable and never switches storage backends',
  { timeout: 20000 },
  async (t) => {
    const { page, base, requests, muse } = await fixture(t);
    await page.route('**/api/v1/agents/' + muse.principal.id + '/native-wake', (route) =>
      route.fulfill({ status: 503, json: { error: { message: 'Temporary status outage' } } }),
    );
    await page.goto(base + '/agents.html#wake-agent=' + muse.principal.id);
    await page.locator('#wake-dialog').waitFor();
    await page.waitForFunction(
      () => document.querySelector('#wake-state').textContent === 'Status unavailable',
      undefined,
      { timeout: 5000 },
    );
    assert.equal(await page.locator('#wake-save').isDisabled(), true);
    assert.equal(requests.filter((item) => item.path.endsWith('/wake/config')).length, 0);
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
