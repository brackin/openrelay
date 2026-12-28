import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  browserTest,
  holdRequest,
  nativeBrowserFixture,
  routeOnce,
  waitForAppIdle,
} from '../../helpers/native-browser.mjs';

async function invite({ api, owner }) {
  return (await api('/invites', owner.access_key, {})).invite.code;
}

async function submit(page, name, credential) {
  await page.fill('#auth-name', name);
  if (credential) await page.fill('#auth-key', credential);
  await page.click('#auth-submit');
}

async function changeInvitation(page, code) {
  await page.evaluate((value) => {
    location.hash = 'invite=' + value;
  }, code);
  await page.waitForFunction(
    (value) => document.querySelector('#auth-key')?.value === value,
    code,
    { timeout: 5000 },
  );
}

test(
  'an incomplete setup response keeps the original proof and can recover the same owner after reload',
  { timeout: 20000 },
  async (t) => {
    const { page, base, setupSecret, api } = await nativeBrowserFixture(t, { initialize: false });
    await page.goto(base + '/manage.html');
    let original;
    await routeOnce(page, '**/api/v1/setup', async (route) => {
      const response = await route.fetch();
      original = await response.json();
      await route.fulfill({ response, json: { principal: original.principal } });
    });
    await submit(page, 'Casey', setupSecret);
    await page.locator('#auth-error').waitFor({ timeout: 5000 });
    assert.equal(await page.locator('#field-secret').count(), 0);
    assert.match(await page.textContent('#auth-error'), /try again|retry/i);
    assert.ok(
      await page.evaluate(() => Boolean(sessionStorage.getItem('openrelay.recovery.setup'))),
    );
    await page.reload();
    await submit(page, 'Casey', setupSecret);
    const key = await page.locator('#field-secret').inputValue({ timeout: 4000 });
    assert.ok(key === original.access_key);
    assert.equal((await api('/me', key)).principal.id, original.principal.id);
    await page.click('#modal-submit');
    await page.locator('#workspace').waitFor();
    assert.equal(
      await page.evaluate(() => sessionStorage.getItem('openrelay.recovery.setup')),
      null,
    );
  },
);

browserTest('a delayed redemption cannot show a private key over another invitation', async (f) => {
  const { page, base } = f;
  const first = await invite(f),
    second = await invite(f);
  await page.goto(base + '/manage.html#invite=' + first);
  const held = await holdRequest(page, '**/api/v1/invites/redeem', { afterFetch: true });
  await submit(page, 'First invitee');
  const original = await (await held.requested).json();
  await changeInvitation(page, second);
  held.release();
  await waitForAppIdle(page);
  assert.equal(await page.locator('#field-secret').count(), 0);
  assert.equal(await page.isEnabled('#auth-submit'), true);
  assert.ok((await page.inputValue('#auth-key')) === second);
  await changeInvitation(page, first);
  await submit(page, 'First invitee');
  assert.ok(
    (await page.locator('#field-secret').inputValue({ timeout: 4000 })) === original.access_key,
  );
});

browserTest(
  'leaving the save-key dialog for another invitation cannot sign in as the previous person',
  async (f) => {
    const { page, base } = f;
    const first = await invite(f),
      second = await invite(f);
    const exchanges = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/v1/session') exchanges.push(request.method());
    });
    await page.goto(base + '/manage.html#invite=' + first);
    await submit(page, 'First invitee');
    await page.locator('#field-secret').waitFor();
    await changeInvitation(page, second);
    await waitForAppIdle(page);
    assert.deepEqual(exchanges, []);
    assert.equal(await page.locator('#field-secret').count(), 0);
    assert.equal(await page.isEnabled('#auth-submit'), true);
  },
);

browserTest(
  'finishing a second invitation leaves the first lost response recoverable in the same tab',
  async (f) => {
    const { page, base } = f;
    const first = await invite(f),
      second = await invite(f);
    let original;
    await page.goto(base + '/manage.html#invite=' + first);
    await routeOnce(page, '**/api/v1/invites/redeem', async (route) => {
      original = await (await route.fetch()).json();
      await route.abort();
    });
    await submit(page, 'First invitee');
    await page.locator('#auth-error').waitFor();
    await changeInvitation(page, second);
    await submit(page, 'Second invitee');
    await page.click('#modal-submit');
    await page.locator('#workspace').waitFor();
    assert.equal(await page.textContent('#account-name'), 'Second invitee');
    const stored = await page.evaluate(() => JSON.stringify(sessionStorage));
    assert.ok(![first, second, original.access_key].some((secret) => stored.includes(secret)));
    await page.goto(base + '/manage.html#invite=' + first);
    await submit(page, 'First invitee');
    await waitForAppIdle(page);
    assert.equal(await page.textContent('#auth-error'), '');
    assert.ok(
      (await page.locator('#field-secret').inputValue({ timeout: 4000 })) === original.access_key,
    );
  },
);

browserTest(
  'a recovery proof from the previous single-invitation format still works',
  async (f) => {
    const { page, base, api } = f;
    const code = await invite(f);
    const recovery_proof = 'b'.repeat(64);
    const original = await api('/invites/redeem', null, { name: 'Rae', code, recovery_proof });
    await page.goto(base + '/manage.html#invite=' + code);
    await page.evaluate(
      (proof) => sessionStorage.setItem('openrelay.recovery.invite', proof),
      recovery_proof,
    );
    await submit(page, 'Rae');
    assert.ok(
      (await page.locator('#field-secret').inputValue({ timeout: 4000 })) === original.access_key,
    );
    await page.click('#modal-submit');
    await page.locator('#workspace').waitFor();
    assert.equal(
      await page.evaluate(() => sessionStorage.getItem('openrelay.recovery.invite')),
      null,
    );
  },
);

browserTest(
  'an unavailable workspace check asks for no credentials and can retry the original destination',
  async ({ page, base }) => {
    const writes = [];
    page.on('request', (request) => {
      if (request.method() !== 'GET') writes.push(new URL(request.url()).pathname);
    });
    await routeOnce(page, '**/api/v1/status', (route) => route.fulfill({ json: {} }));
    await page.goto(base + '/manage.html#return=%2Fagents.html');
    for (let attempt = 0; attempt < 2; attempt++) {
      await page.locator('#boot-retry').waitFor({ timeout: 5000 });
      if (attempt === 0)
        await routeOnce(page, '**/api/v1/me', (route) => route.abort('connectionreset'));
      assert.equal(await page.getAttribute('#onboarding', 'data-mode'), 'unavailable');
      assert.equal(await page.isVisible('#auth-form'), false);
      assert.equal(await page.isVisible('#auth-switch'), false);
      assert.match(await page.textContent('#auth-error'), /try again/i);
      await page.getByRole('button', { name: 'Try again' }).click();
    }
    await page.locator('#onboarding[data-mode="login"] #auth-form').waitFor();
    assert.equal(new URL(page.url()).hash, '#return=%2Fagents.html');
    assert.equal(await page.isVisible('#boot-retry'), false);
    assert.deepEqual(writes, []);
  },
);

for (const path of ['/', '/manage.html']) {
  browserTest(
    'a different account returned by /me cannot open the workspace after a private link to ' + path,
    async (f) => {
      const { page, base, owner } = f;
      const calls = [];
      page.on('request', (request) => {
        const url = new URL(request.url());
        if (['/api/v1/principals', '/api/v1/team', '/api/v1/browser/read'].includes(url.pathname))
          calls.push(url.pathname);
      });
      let expected;
      await routeOnce(page, '**/api/v1/me', (route) => {
        expected = route.request().headers()['x-openrelay-expected-principal'];
        return route.fulfill({
          json: {
            principal: { ...owner.principal, id: 'hum_other', name: 'Someone else', kind: 'human' },
          },
        });
      });
      await page.goto(base + path + '#access_key=' + owner.access_key);
      const error = page.locator(path === '/' ? '#boot-error-text' : '#auth-error');
      await error.waitFor({ timeout: 5000 });
      await waitForAppIdle(page);
      assert.deepEqual(calls, []);
      assert.equal(expected, owner.principal.id);
      assert.equal(new URL(page.url()).pathname, path);
      assert.match(await error.textContent(), /account|identity/i);
    },
  );
}

browserTest('a late private link cannot overwrite the cookie for a newer sign-in', async (f) => {
  const { page, base, owner, api } = f;
  const second = await api('/invites/redeem', null, { name: 'Rae', code: await invite(f) });
  const held = await holdRequest(page, '**/api/v1/session');
  await page.goto(base + '/#access_key=' + owner.access_key);
  await held.requested;
  try {
    await page.evaluate((key) => {
      location.hash = 'access_key=' + key;
    }, second.access_key);
    await page.locator('#workspace').waitFor({ timeout: 5000 });
    assert.equal(await page.textContent('#account-name'), 'Rae');
  } finally {
    held.release();
  }
  await waitForAppIdle(page);
  const current = await (await page.request.get(base + '/api/v1/me')).json();
  assert.equal(current.principal.id, second.principal.id);
  await page.reload();
  await page.locator('#workspace').waitFor({ timeout: 5000 });
  assert.equal(await page.textContent('#account-name'), 'Rae');
});

test('a page that keeps rejecting a valid session stops on the sign-in form instead of looping', async (t) => {
  const f = await nativeBrowserFixture(t),
    { page } = f;
  await f.signIn();
  // /me still accepts the session, but Chat's own history request always answers 401.
  await page.route('**/api/v1/team**', (route) =>
    route.fulfill({
      status: 401,
      json: { error: { code: 'unauthorized', message: 'Sign in again.' } },
    }),
  );
  let chatVisits = 0;
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame() && new URL(frame.url()).pathname === '/') chatVisits++;
  });
  await page.goto(f.base + '/');
  await page.waitForFunction(() =>
    document.querySelector('#auth-error')?.textContent.includes('could not open with this session'),
  );
  assert.equal(new URL(page.url()).pathname, '/manage.html');
  assert.equal(await page.locator('#auth-form').isVisible(), true);
  assert.equal(chatVisits, 2, 'Chat opens once, returns once after sign-in, then the loop stops');
});

test('signed-out Chat checks initialization only on the sign-in page and shows the mobile form', async (t) => {
  const { page, base } = await nativeBrowserFixture(t);
  const checks = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/v1/status')
      checks.push(new URL(request.frame().url()).pathname);
  });
  await page.setViewportSize({ width: 390, height: 500 });
  await page.goto(base + '/');
  await page.locator('#auth-form').waitFor();
  assert.deepEqual(checks, ['/manage.html']);
  assert.equal(page.url(), base + '/manage.html#return=%2F');
  assert.ok(await page.locator('body > .topbar').isVisible());
  await page.locator('#auth-key').fill('A test entry');
  assert.equal(await page.locator('#auth-key').inputValue(), 'A test entry');
});
