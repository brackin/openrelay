import assert from 'node:assert/strict';
import {
  signOut,
  browserTest,
  dispatchOnline,
  topicButton,
} from '../../helpers/native-browser.mjs';

async function expireSession(page) {
  await page.context().clearCookies();
  await dispatchOnline(page);
  await page.locator('#auth-form').waitFor();
}

browserTest(
  'sign-out starts on Cancel in Chat and Settings and leaves the session and drafts alone on dismissal',
  async ({ page, start, base, owner }) => {
    await start();
    const text = 'Keep this draft when I change my mind.';
    await page.fill('#main-message', text);
    const deletions = [];
    page.on('request', (request) => {
      if (request.method() === 'DELETE') deletions.push(new URL(request.url()).pathname);
    });
    const trigger = page.locator('#logout');
    const dialog = page.getByRole('dialog', { name: 'Sign out?' });
    const cancel = dialog.getByRole('button', { name: 'Cancel' });
    for (const settings of [false, true]) {
      if (settings) await page.goto(base + '/agents.html#access');
      await trigger.waitFor();
      await trigger.press('Enter');
      await dialog.waitFor();
      assert.match(await dialog.innerText(), /access key.*drafts in this tab will be deleted/);
      assert.ok(await cancel.evaluate((button) => button === document.activeElement));
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      assert.ok(await trigger.evaluate((button) => button === document.activeElement));
      await trigger.click();
      await cancel.click();
      await dialog.waitFor({ state: 'hidden' });
      assert.equal(await trigger.isEnabled(), true);
      assert.equal((await page.request.get(base + '/api/v1/me')).status(), 200);
      assert.ok(
        await page.evaluate(
          ({ id, text }) => sessionStorage.getItem('openrelay-drafts:' + id)?.includes(text),
          { id: owner.principal.id, text },
        ),
      );
    }
    assert.deepEqual(deletions, []);
    await page.goto(base + '/');
    await page.waitForFunction(
      (draft) => document.querySelector('#main-message')?.value === draft,
      text,
    );
  },
);

browserTest(
  'drafts restore after session expiry and explicit sign-out clears private drafts',
  { timeout: 30000 },
  async ({ page, owner, send, muse, start }) => {
    await send(muse, 'A conversation');
    await start();
    await page.locator('#main-message').fill('Keep this unsent message.');
    await page.locator('#logout').click();
    await page.locator('#sign-out-dialog').waitFor();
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
    await signOut(page);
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

browserTest(
  'late failures from previous conversations cannot overwrite the current view',
  { timeout: 30000 },
  async (f) => {
    const { page } = f;
    const direct = (agent) => f.send(f.owner, 'Direct', { to: [agent.principal.id] });
    const muse = await direct(f.muse),
      grok = await direct(f.grok);
    const topicMessage = (text) => f.send(f.muse, text);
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
    await topicButton(page, a).click();
    await topic.requested;
    await topicButton(page, b).click();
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

browserTest(
  'a successful send stays successful when refreshing messages fails',
  { timeout: 30000 },
  async ({ page, app, start }) => {
    await start();
    await page.locator('#main-message').fill('This send succeeds.');
    let sends = 0;
    let failed = 0;
    // The first page of new messages now rides on the change snapshot.
    // Fail only a transcript read triggered after the send starts.
    await page.route('**/api/v1/browser/changes', (route) => {
      if (!sends || !route.request().headers()['x-openrelay-transcript']) return route.continue();
      failed++;
      return route.fulfill({
        status: 503,
        json: { error: { message: 'Refresh is temporarily unavailable.' } },
      });
    });
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/v1/messages')
        sends++;
    });
    await page.locator('#main-send').click();
    await page.locator('#workspace-error').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#main-send-result').innerText(), 'Message sent.');
    assert.equal(await page.locator('#main-send-error').isHidden(), true);
    assert.equal(await page.locator('#main-message').inputValue(), '');
    assert.ok(failed > 0);
    assert.equal(sends, 1);
    assert.equal(app.database.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 1);
  },
);

browserTest(
  'shared-instruction drafts survive reload and expiry, respect conflicts, and clear after save',
  { timeout: 30000 },
  async ({ page, base, owner, api, signIn }) => {
    const draft = 'openrelay-skill-draft:' + owner.principal.id;
    const policy = () => api('/coordination', owner.access_key);
    await signIn();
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
    await signIn();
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
