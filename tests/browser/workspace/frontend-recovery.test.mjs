import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture as fixture } from '../../helpers/native-browser.mjs';

async function expireSession(page) {
  await page.context().clearCookies();
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.locator('#auth-form').waitFor();
}

test(
  'drafts restore after session expiry and explicit sign-out clears private drafts',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page, owner } = f;
    await f.send(f.muse.token.token, 'A conversation', { thread_id: f.team.id });
    await f.start();
    await page.locator('#main-message').fill('Keep this unsent message.');
    await expireSession(page);
    assert.equal(
      new URL(page.url()).pathname + new URL(page.url()).hash,
      '/manage.html#return=%2F',
      'Chat sends an expired session to the one sign-in page',
    );
    await page.locator('#auth-key').fill(owner.access_key);
    await page.locator('#auth-submit').click();
    await page.locator('.topic-entry').first().waitFor();
    assert.equal(await page.locator('#main-message').inputValue(), 'Keep this unsent message.');
    const drafts = 'openrelay-drafts:' + owner.principal.id;
    const skill = 'openrelay-skill-draft:' + owner.principal.id;
    assert.ok(await page.evaluate((key) => sessionStorage.getItem(key), drafts));
    await page.evaluate((key) => sessionStorage.setItem(key, 'private instructions draft'), skill);
    await page.locator('#logout').click();
    await page.locator('#auth-form').waitFor({ state: 'visible' });
    for (const key of [drafts, skill])
      assert.equal(await page.evaluate((key) => sessionStorage.getItem(key), key), null);
  },
);

// A stale server error must not replace the newer conversation on screen.
async function delayedFailure(page, path, message) {
  const arrived = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route('**/api/v1/' + path + '?*', async (route) => {
    arrived.resolve();
    await release.promise;
    await route.fulfill({ status: 500, json: { error: { message } } });
  });
  return {
    requested: arrived.promise,
    async finish() {
      const response = page.waitForResponse((r) => r.url().includes('/api/v1/' + path + '?'));
      release.resolve();
      await response;
    },
  };
}

test(
  'late failures from previous conversations cannot overwrite the current view',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const direct = (agent) => f.send(f.owner.access_key, 'Direct', { to: [agent.principal.id] });
    const muse = await direct(f.muse),
      grok = await direct(f.grok);
    const topicMessage = (text) => f.send(f.muse.token.token, text, { thread_id: f.team.id });
    const a = await topicMessage('Topic a'),
      b = await topicMessage('Topic b');
    await f.start();
    const thread = await delayedFailure(
      page,
      'threads/' + muse.thread_id,
      'Old conversation failure.',
    );
    await page.locator('[data-action="thread"][data-id="' + muse.thread_id + '"]').click();
    await thread.requested;
    await page.locator('[data-action="thread"][data-id="' + grok.thread_id + '"]').click();
    await page.waitForFunction(
      () => document.querySelector('#thread-title').textContent === 'Grok Bot',
    );
    await thread.finish();
    await page.waitForFunction(
      () => document.querySelector('#messages').getAttribute('aria-busy') === 'false',
    );
    assert.equal(await page.locator('#workspace-error').isHidden(), true);
    assert.equal(await page.locator('#thread-title').innerText(), 'Grok Bot');
    await page.locator('#team-link').click();
    const topic = await delayedFailure(page, 'topics/' + a.id, 'Old topic failure.');
    await page.locator('[data-action="open-topic"][data-id="' + a.id + '"]').click();
    await topic.requested;
    await page.locator('[data-action="open-topic"][data-id="' + b.id + '"]').click();
    await page.waitForFunction(() =>
      document.querySelector('#topic-root').textContent.includes('Topic b'),
    );
    await topic.finish();

    await page.waitForFunction(
      () => document.querySelector('#topic-messages').getAttribute('aria-busy') === 'false',
    );
    assert.equal(await page.locator('#workspace-error').isHidden(), true);
    assert.equal(await page.locator('#topic-history-status').innerText(), 'No replies yet.');
  },
);

test(
  'a successful send stays successful when refreshing messages fails',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page, app } = f;
    await f.start();
    await page.locator('#main-message').fill('This send succeeds.');
    await page.route('**/api/v1/team?*', (route) =>
      route.fulfill({
        status: 503,
        json: { error: { message: 'Refresh is temporarily unavailable.' } },
      }),
    );
    let sends = 0;
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/v1/messages')
        sends++;
    });
    await page.locator('#main-send').click();
    await page.locator('#workspace-error').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#main-send-result').innerText(), 'Message sent.');
    assert.equal(await page.locator('#main-send-error').isHidden(), true);
    assert.equal(await page.locator('#main-message').inputValue(), '');
    assert.equal(sends, 1);
    assert.equal(app.database.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 1);
  },
);

test(
  'shared-instruction drafts survive reload and expiry, respect conflicts, and clear after save',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page, base, owner, api } = f;
    const draft = 'openrelay-skill-draft:' + owner.principal.id;
    const policy = () => api('/coordination', owner.access_key);
    await f.signIn();
    await page.goto(base + '/agents.html');
    await page.locator('#instructions-tab').click();
    await page.locator('#edit-skill').click();
    await page.locator('#skill-instructions').fill('Unsaved coordination improvements.');
    await page.reload();
    await page.waitForFunction(() => !document.querySelector('#skill-instructions').readOnly);
    assert.equal(
      await page.locator('#skill-instructions').inputValue(),
      'Unsaved coordination improvements.',
    );
    await expireSession(page);
    assert.equal(
      new URL(page.url()).hash,
      '#return=%2Fagents.html%23instructions',
      'Settings sends an expired session to the one sign-in page',
    );
    const update = await page.request.put(base + '/api/v1/coordination', {
      headers: { Authorization: 'Bearer ' + owner.access_key },
      data: { expected_version: 1, instructions: 'A newer shared version.' },
    });
    assert.ok(update.ok());
    await f.signIn();
    await page.goto(base + '/agents.html');
    await page.waitForFunction(() => !document.querySelector('#skill-instructions').readOnly);
    assert.equal(
      await page.locator('#skill-instructions').inputValue(),
      'Unsaved coordination improvements.',
    );
    assert.equal(await page.locator('#version-conflict').isVisible(), true);
    await page.locator('#save-skill').click();
    await page.waitForFunction(() =>
      document.querySelector('#save-result').textContent.includes('Another version'),
    );
    assert.equal((await policy()).instructions, 'A newer shared version.');
    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('#load-latest').click();
    assert.equal(await page.locator('#skill-instructions').inputValue(), 'A newer shared version.');
    assert.equal(await page.evaluate((key) => sessionStorage.getItem(key), draft), null);
    await page.locator('#skill-instructions').fill('A reviewed new version.');
    await page.locator('#save-skill').click();
    await page.waitForFunction(() =>
      document.querySelector('#save-result').textContent.includes('Version 3 saved'),
    );
    assert.equal(await page.evaluate((key) => sessionStorage.getItem(key), draft), null);
    assert.equal((await policy()).instructions, 'A reviewed new version.');
  },
);
