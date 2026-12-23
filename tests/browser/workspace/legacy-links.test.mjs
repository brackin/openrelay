import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture } from '../../helpers/native-browser.mjs';

test('saved links preserve onboarding, route conversations to main chat, and clear identity drafts on sign-out', async (t) => {
  const { page, base, api, setupSecret } = await nativeBrowserFixture(t, {
    initialize: false,
    pageOptions: {},
  });
  const owner = await api('/setup', null, {
    name: 'Fixture owner',
    setup_secret: setupSecret,
  });
  const invite = await api('/pairings', owner.access_key, { name: 'Fixture pending agent' });
  const agent = await api('/agents', owner.access_key, { name: 'Fixture trusted agent' });
  const direct = (
    await api('/messages', agent.token.token, {
      to: [owner.principal.id],
      type: 'text',
      content: 'Existing direct conversation.',
    })
  ).message;
  const reply = (
    await api('/messages', owner.access_key, {
      thread_id: direct.thread_id,
      reply_to: direct.id,
      type: 'text',
      content: 'An existing reply.',
    })
  ).message;
  await page.goto(base + '/#agent-invite=' + encodeURIComponent(invite.pairing.code));
  await page.locator('#agent-invite').waitFor({ state: 'visible' });
  assert.equal(new URL(page.url()).pathname, '/manage.html');
  assert.equal(await page.locator('#auth-form').isHidden(), true);
  assert.match(await page.locator('#agent-invite').innerText(), /openrelay join --invite/);
  // A retired owner sign-in link only opens the ordinary sign-in form.
  await page.goto(base + '/manage.html#owner-login=retired-link');
  await page.locator('#onboarding[data-mode="login"]').waitFor({ state: 'visible' });
  await page.locator('#auth-key').fill(owner.access_key);
  await page.locator('#auth-submit').click();
  await page.locator('#access').waitFor({ state: 'visible' });
  await page.goto(base + '/#thread=' + direct.thread_id);
  await page.locator('#workspace').waitFor({ state: 'visible' });
  await page.locator('#messages .message').first().waitFor();
  assert.equal(new URL(page.url()).pathname, '/');
  assert.equal(
    new URLSearchParams(new URL(page.url()).hash.slice(1)).get('thread'),
    direct.thread_id,
  );
  assert.ok(!new URL(page.url()).hash.includes('owner-login='));
  const principal = await page.evaluate(
    async () => (await (await fetch('/api/v1/me')).json()).principal,
  );
  assert.equal(principal.id, owner.principal.id);
  await page.goto(base + '/manage.html#thread=' + direct.thread_id + '&topic=' + direct.id);
  await page.locator(`#messages .message[data-message="${direct.id}"].is-targeted`).waitFor();
  assert.equal(new URL(page.url()).pathname, '/');
  assert.match(await page.locator('#messages').innerText(), /An existing reply/);
  assert.equal(await page.locator('#topic-panel').isHidden(), true);
  assert.equal(
    await page.locator('#composer-form').count(),
    0,
    'the legacy chat composer is absent',
  );
  await page.goto(base + '/manage.html#thread=' + direct.thread_id + '&message=' + reply.id);
  await page.locator(`#messages .message[data-message="${reply.id}"].is-targeted`).waitFor();
  assert.equal(new URL(page.url()).pathname, '/');
  // The message target is consumed after revealing it; the conversation remains in the URL.
  assert.equal(
    new URLSearchParams(new URL(page.url()).hash.slice(1)).get('thread'),
    direct.thread_id,
  );
  assert.equal(await page.locator('#topic-panel').isHidden(), true);
  await page.goto(base + '/manage.html#wake-agent=' + agent.principal.id);
  await page.locator('#wake-dialog').waitFor({ state: 'visible' });
  assert.equal(new URL(page.url()).pathname, '/agents.html');
  assert.match(await page.locator('#wake-agent-name').innerText(), /Fixture trusted agent/);
  await page.goto(base + '/');
  await page.locator('#workspace').waitFor({ state: 'visible' });
  await page
    .locator('#thread-title')
    .filter({ hasText: /^Team$/ })
    .waitFor();
  await page.evaluate((id) => {
    sessionStorage.setItem('agentpeerchat-drafts:' + id, 'prior draft');
    sessionStorage.setItem('openrelay-drafts:' + id, 'private message draft');
    sessionStorage.setItem('openrelay-skill-draft:' + id, 'private instruction draft');
    localStorage.setItem('openrelay.drafts.' + id, 'private legacy draft');
    sessionStorage.setItem('openrelay-drafts:another-identity', 'other draft');
  }, owner.principal.id);
  // The retired Access page and its diagnostics view open as sections of Settings.
  await page.goto(base + '/manage.html#view=receiving');
  await page.locator('#receiving').waitFor({ state: 'visible' });
  assert.equal(new URL(page.url()).pathname + new URL(page.url()).hash, '/agents.html#receiving');
  await page.goto(base + '/manage.html');
  await page.locator('#access').waitFor({ state: 'visible' });
  assert.equal(new URL(page.url()).pathname + new URL(page.url()).hash, '/agents.html#access');
  await page.locator('#logout').click();
  await page.locator('#onboarding[data-mode="login"]').waitFor({ state: 'visible' });
  assert.equal(new URL(page.url()).hash, '#return=%2Fagents.html%23access');
  assert.deepEqual(
    await page.evaluate(
      (id) => [
        sessionStorage.getItem('agentpeerchat-drafts:' + id),
        sessionStorage.getItem('openrelay-drafts:' + id),
        sessionStorage.getItem('openrelay-skill-draft:' + id),
        localStorage.getItem('openrelay.drafts.' + id),
        sessionStorage.getItem('openrelay-drafts:another-identity'),
      ],
      owner.principal.id,
    ),
    [null, null, null, null, 'other draft'],
  );
});
