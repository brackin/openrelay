import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  signOut,
  nativeBrowserFixture as fixture,
  holdRequest,
  waitForAppIdle,
  dispatchOnline,
} from '../../helpers/native-browser.mjs';
import { settleLayout } from '../../helpers/browser.mjs';

const reply = (route, status, body) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
async function contactPage(t) {
  const f = await fixture(t);
  const invitation = await f.api('/invites', f.owner.access_key, {});
  await f.api('/invites/redeem', null, { code: invitation.invite.code, name: 'Contact fixture' });
  await f.signIn();
  await f.page.goto(f.base + '/agents.html#access');
  return f;
}

test('a directory refresh started before a profile save cannot restore the old account name', async (t) => {
  const f = await fixture(t);
  const { page } = f;
  await f.signIn();
  await page.goto(f.base + '/agents.html#access');
  await waitForAppIdle(page);
  const snapshot = await holdRequest(page, '**/api/v1/principals', { afterFetch: true });
  await dispatchOnline(page);
  await snapshot.requested;
  try {
    await page.click('#edit-account');
    await page.fill('#field-name', 'New name');
    await page.click('#modal-submit');
    await page.locator('#account-name').filter({ hasText: 'New name' }).waitFor({ timeout: 4000 });
  } finally {
    snapshot.release();
  }
  await waitForAppIdle(page);
  assert.equal(await page.innerText('#account-name'), 'New name');
  assert.equal(await page.innerText('#settings-name'), 'New name');
  assert.equal((await f.api('/me', f.owner.access_key)).principal.name, 'New name');
});

test('a contact restored to the same name still uses its latest profile revision', async (t) => {
  const { page, app } = await contactPage(t);
  const card = page.locator('#principal-grid [data-person]');
  await card.waitFor();
  await waitForAppIdle(page);
  const id = await card.getAttribute('data-person');
  const rename = app.database.prepare('UPDATE principals SET name=? WHERE id=?');
  rename.run('Temporary name', id);
  rename.run('Contact fixture', id);
  await dispatchOnline(page);
  await waitForAppIdle(page);
  await card.locator('summary').click();
  await card.getByRole('button', { name: 'Edit profile' }).click();
  await page.fill('#field-name', 'Saved name');
  const saved = page.waitForResponse(
    (response) =>
      response.url().endsWith('/principals/' + id) && response.request().method() === 'PATCH',
  );
  await page.click('#modal-submit');
  assert.equal((await saved).status(), 200);
  await card.getByText('Saved name', { exact: true }).waitFor();
});

test('contact messaging reports failures, suppresses duplicate attempts and can retry successfully', async (t) => {
  const { page } = await contactPage(t);
  const button = page.locator('[data-start-thread]');
  await button.waitFor();
  const entered = Promise.withResolvers(),
    released = Promise.withResolvers();
  let requests = 0;
  await page.route('**/api/v1/threads', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    requests++;
    if (requests > 1) return route.continue();
    entered.resolve();
    await released.promise;
    await reply(route, 503, { error: { message: 'Please retry this contact request.' } });
  });
  await button.click();
  await entered.promise;
  assert.equal(await button.isDisabled(), true);
  await button.dispatchEvent('click');
  await button.dispatchEvent('click');
  released.resolve();
  await page.waitForFunction(
    () => document.querySelector('#toast').textContent === 'Please retry this contact request.',
  );
  assert.equal(await page.locator('#toast').isVisible(), true);
  assert.equal(requests, 1);
  await page.waitForFunction(() => !document.querySelector('[data-start-thread]').disabled);
  await button.click();
  await page.waitForURL((url) => url.pathname === '/' && url.hash.startsWith('#thread='));
  assert.equal(requests, 2);
  await page.locator('#workspace').waitFor();
});

async function pendingContact(t) {
  const { page } = await contactPage(t);
  const entered = Promise.withResolvers(),
    released = Promise.withResolvers();
  await page.route('**/api/v1/threads', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    entered.resolve();
    await released.promise;
    // Signing out navigates away and can cancel the request.
    try {
      await reply(route, 200, { thread: { id: 'thr_stale_contact' } });
    } catch (error) {
      if (!route.request().failure()) throw error;
    }
  });
  await page.locator('[data-start-thread]').click();
  await entered.promise;
  return { page, release: released.resolve };
}

test('a pending contact request cannot redirect or sign out a later page state', async (t) => {
  const { page, release } = await pendingContact(t);
  await signOut(page);
  await page.locator('#onboarding[data-mode="login"]').waitFor();
  release();
  await page.waitForLoadState('networkidle');
  await settleLayout(page);
  assert.equal(new URL(page.url()).pathname, '/manage.html');
  assert.equal(await page.locator('#onboarding[data-mode="login"]').isVisible(), true);
});

test('contact authentication failure returns to sign-in with no unhandled error', async (t) => {
  const { page, base } = await contactPage(t);
  // The session expires while the request is on its way.
  await page.route('**/api/v1/threads', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await page.request.delete(base + '/api/v1/session', { headers: { Origin: base } });
    await reply(route, 401, { error: { message: 'Sign in again.' } });
  });
  await page.locator('[data-start-thread]').click();
  await page.locator('#onboarding[data-mode="login"]').waitFor();
  assert.equal(new URL(page.url()).hash, '#return=%2Fagents.html%23access');
});

test('switching to diagnostics and back invalidates a pending contact redirect', async (t) => {
  const { page, release } = await pendingContact(t);
  await page.evaluate(() => {
    location.hash = 'receiving';
  });
  await page.locator('#receiving').waitFor();
  await page.locator('#access-tab').click();
  await page.locator('#access').waitFor();
  const response = page.waitForResponse(
    (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/v1/threads',
  );
  release();
  await response;
  await settleLayout(page);
  assert.equal(new URL(page.url()).pathname, '/agents.html');
  assert.equal(await page.locator('#access').isVisible(), true);
  assert.equal(await page.locator('[data-start-thread]').isDisabled(), false);
});

test('a dropped invitation check can resume in the same tab without keeping a link in the address bar', async (t) => {
  const { page, base } = await fixture(t);
  const attempts = [];
  await page.route('**/api/v1/pairings/resolve', (route) => {
    attempts.push(route.request().postDataJSON().code);
    if (attempts.length === 1) return route.abort('connectionreset');
    if (attempts.length === 2) return reply(route, 503, {});
    return reply(route, 200, { invitation: { expires_at: '2030-01-01T00:00:00Z' } });
  });
  await page.goto(base + '/manage.html#agent-invite=agp_repeat&skill-host=hermes');
  const retry = page.getByRole('button', { name: 'Retry invitation check' });
  for (let i = 0; i < 2; i++) {
    await page.locator('#invite-error').waitFor();
    assert.equal(new URL(page.url()).hash, '');
    assert.equal(await page.isVisible('#invite-summary'), false);
    assert.match(await page.innerText('#invite-error'), /Keep this tab open/);
    assert.equal(await page.locator('#invite-command').textContent(), '');
    assert.equal(await retry.isVisible(), true);
    await retry.click();
  }
  await page.locator('#copy-invite-command').waitFor();
  assert.equal(await retry.isVisible(), false);
  assert.match(await page.innerText('#manual-notice'), /doesn’t turn on automatic notifications/);
  assert.match(
    await page.getAttribute('#copy-invite-command', 'aria-describedby'),
    /manual-notice/,
  );
  assert.match(
    await page.locator('#invite-command').textContent(),
    /SKILL_HOST=hermes .*agp_repeat.*--manual/,
  );
  assert.deepEqual(attempts, Array(3).fill('agp_repeat'));
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined });
  });
  assert.equal(await page.isVisible('#invite-command'), false);
  await page.click('#copy-invite-command');
  await page.locator('#invite-copy-status').filter({ hasText: 'manually' }).waitFor();
  assert.equal(await page.isVisible('#invite-command'), true);
  assert.ok(
    await page
      .locator('#invite-command')
      .evaluate((code) => getSelection().toString() === code.textContent),
  );
});

test('invitation navigation and Back ignore old resolutions and clear the active invitation', async (t) => {
  const f = await fixture(t),
    { page } = f;
  const firstEntered = Promise.withResolvers(),
    firstRelease = Promise.withResolvers(),
    thirdEntered = Promise.withResolvers(),
    thirdRelease = Promise.withResolvers();
  const calls = [];
  await page.route('**/api/v1/pairings/resolve', async (route) => {
    const code = route.request().postDataJSON().code;
    calls.push(code);
    if (code === 'agp_first') {
      firstEntered.resolve();
      await firstRelease.promise;
      return reply(route, 410, { error: { message: 'Old invitation expired.' } });
    }
    if (code === 'agp_third') {
      thirdEntered.resolve();
      await thirdRelease.promise;
    }
    await reply(route, 200, {
      invitation: { status: 'open', expires_at: '2030-01-01T00:00:00Z' },
    });
  });
  await page.goto(f.base + '/manage.html#agent-invite=agp_first', {
    waitUntil: 'domcontentloaded',
  });
  await firstEntered.promise;
  await page.evaluate(() => {
    location.hash = 'agent-invite=agp_second';
  });
  await page.waitForFunction(() =>
    document.querySelector('#invite-summary').textContent.includes('is open until'),
  );
  const response = page.waitForResponse((r) => r.request().postData()?.includes('agp_first'));
  firstRelease.resolve();
  await response;
  await settleLayout(page);
  assert.match(await page.locator('#invite-summary').textContent(), /is open until/);
  assert.equal(await page.locator('#invite-steps').isVisible(), true);
  assert.equal(await page.locator('#invite-error').isVisible(), false);
  assert.match(await page.locator('#invite-command').textContent(), /agp_second/);
  await page.evaluate(() => {
    location.hash = 'agent-invite=agp_third';
  });
  await thirdEntered.promise;
  await page.locator('#invite-back').click();
  const thirdResponse = page.waitForResponse((r) => r.request().postData()?.includes('agp_third'));
  thirdRelease.resolve();
  await thirdResponse;
  await settleLayout(page);
  assert.equal(await page.locator('#onboarding[data-mode="login"]').isVisible(), true);
  assert.equal(await page.locator('#agent-invite').isVisible(), false);
  assert.deepEqual(calls, ['agp_first', 'agp_second', 'agp_third']);
});

test('closing or switching wake dialogs fences old status and authorization responses', async (t) => {
  const f = await fixture(t),
    { page, muse, grok } = f;
  await f.signIn();
  const entered = Promise.withResolvers(),
    released = Promise.withResolvers();
  const heldPath = `/api/v1/agents/${muse.principal.id}/native-wake`;
  await page.route('**' + heldPath, async (route) => {
    entered.resolve();
    await released.promise;
    await reply(route, 401, { error: { message: 'Old request expired.' } });
  });
  await page.goto(f.base + '/agents.html#wake-agent=' + muse.principal.id, {
    waitUntil: 'domcontentloaded',
  });
  await entered.promise;
  await page.locator('#wake-dialog').waitFor();
  await page.locator('#wake-close').click();
  await page.evaluate((id) => {
    location.hash = 'wake-agent=' + id;
  }, grok.principal.id);
  await page.waitForFunction(
    () =>
      document.querySelector('#wake-agent-name').textContent === 'Grok Bot' &&
      !document.querySelector('#wake-refresh').disabled,
  );
  const response = page.waitForResponse((r) => new URL(r.url()).pathname === heldPath);
  released.resolve();
  await response;
  await settleLayout(page);
  assert.equal(await page.locator('#workspace').isVisible(), true);
  assert.equal(await page.locator('#wake-agent-name').textContent(), 'Grok Bot');
  assert.equal(await page.locator('#wake-error').isVisible(), false);
  await page.locator('#wake-method').selectOption('grok');
  await page.locator('#wake-url').fill('https://api2.cursor.sh/automations/webhook/unused-fixture');
  await page.locator('#wake-token').fill('fixture-write-only');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#wake-dialog').isVisible(), false);
  assert.equal(await page.locator('#wake-token').inputValue(), '');
  assert.equal(await page.locator('#wake-url').inputValue(), '');
});

test('session expiry closes a pending wake edit and opens sign-in with a return to Settings', async (t) => {
  const f = await fixture(t),
    { page, muse } = f;
  await f.signIn();
  await page.goto(f.base + '/agents.html#wake-agent=' + muse.principal.id);
  await page.waitForFunction(() => !document.querySelector('#wake-refresh').disabled);
  await page.locator('#wake-method').selectOption('grok');
  await page.locator('#wake-url').fill('https://api2.cursor.sh/automations/webhook/unused-fixture');
  await page.locator('#wake-token').fill('fixture-write-only');
  const entered = Promise.withResolvers(),
    released = Promise.withResolvers();
  await page.route('**/api/v1/agents/' + muse.principal.id + '/native-wake', async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    entered.resolve();
    await released.promise;
    await reply(route, 200, { supported: true, configured: true, state: 'idle' });
  });
  await page.locator('#wake-save').click();
  await entered.promise;
  assert.equal(
    (await page.request.delete(f.base + '/api/v1/session', { headers: { Origin: f.base } })).ok(),
    true,
  );
  await dispatchOnline(page);
  await page.locator('#auth-form').waitFor();
  released.resolve();
  assert.equal(
    new URL(page.url()).pathname + new URL(page.url()).hash,
    '/manage.html#return=%2Fagents.html',
  );
  assert.equal(
    await page.locator('#wake-dialog, #wake-token').count(),
    0,
    'the pending wake edit closed with the signed-out page',
  );
});

test('a delayed invite cannot replace a different form or reveal a link after navigation', async (t) => {
  const { page, base, owner } = await fixture(t);
  await page.goto(base + '/manage.html#access_key=' + owner.access_key);
  const pending = Promise.withResolvers(),
    release = Promise.withResolvers();
  await page.route('**/api/v1/invites', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    assert.equal(response.status(), 201);
    pending.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  await page.click('#invite-human');
  await pending.promise;
  await page.evaluate(() => {
    location.hash = 'receiving';
  });
  await page.locator('#receiving').waitFor();
  await page.click('#access-tab');
  await page.click('#edit-account');
  release.resolve();
  await page.locator('#toast').filter({ hasText: 'Revoke the unused invitation' }).waitFor();
  assert.equal(await page.locator('#modal-title').innerText(), 'Edit profile');
  assert.equal(await page.locator('#field-secret').count(), 0);
});
