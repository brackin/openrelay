import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  agentSettingsFixture,
  holdRequest,
  waitForAppIdle,
  dispatchOnline,
} from '../../helpers/native-browser.mjs';

async function settings(t) {
  const f = await agentSettingsFixture(t);
  f.page.setDefaultTimeout(6500);
  return f;
}

const row = (f, agent) => f.page.locator('[data-agent-id="' + agent.principal.id + '"]');
const status = (page, title) =>
  page.waitForFunction(
    (expected) => document.querySelector('#test-title').textContent === expected,
    title,
  );

async function allowOneCopy(page) {
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        async writeText(value) {
          if (window.promptText) throw Error('Clipboard blocked');
          window.promptText = value;
        },
      },
    });
  });
}

test('a manual agent’s list shortcut keeps its selected prompt through a refresh', async (t) => {
  const f = await settings(t),
    { page, owner, muse } = f;
  const id = muse.principal.id;
  const list = page.locator('#agent-list');
  const shortcut = list.getByRole('button', { name: 'Copy prompt for Muse' });
  assert.equal(await shortcut.count(), 0);
  const message = await f.send(owner, 'Private request', { to: [id] });
  await page.setViewportSize({ width: 320, height: 680 });
  await dispatchOnline(page);
  await shortcut.waitFor();
  await allowOneCopy(page);
  await shortcut.click();
  assert.equal(await page.isVisible('#agent-dialog'), false);
  assert.match(await list.getByRole('status').innerText(), /Copied/);
  await shortcut.click();
  const fallback = list.locator('textarea:visible');
  await fallback.waitFor();
  const refreshed = page.waitForResponse('**/api/v1/agents/receiving*');
  await dispatchOnline(page);
  await refreshed;
  await waitForAppIdle(page);
  assert.ok(
    await fallback.evaluate(
      (node) =>
        node === document.activeElement &&
        !node.selectionStart &&
        node.selectionEnd === node.value.length,
    ),
  );
  assert.equal(await fallback.inputValue(), await page.evaluate(() => window.promptText));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await row(f, muse).click();
  await page.click('#agent-check');
  assert.equal(await page.inputValue('#agent-check-prompt'), await fallback.inputValue());
  await page.click('#agent-detail-close');
  await f.api('/messages/' + message.id + '/ack', muse.token.token, {});
  await dispatchOnline(page);
  await shortcut.waitFor({ state: 'detached' });
});

test('waiting messages take priority over a test and the prompt contains no mailbox content', async (t) => {
  const f = await settings(t),
    { page, muse, owner } = f;
  const id = muse.principal.id;
  const waiting = await f.send(owner, 'Private request', { to: [id] });
  await page.setViewportSize({ width: 320, height: 680 });
  await page.goto(f.base + '/agents.html#agent=' + id);
  await dispatchOnline(page);
  const copy = page.locator('#agent-dialog').getByRole('button', { name: 'Copy prompt for Muse' });
  await copy.waitFor();
  const subtitle = row(f, muse).locator('.agent-activity');
  assert.equal(await subtitle.innerText(), 'Checks when asked · 1 waiting');
  assert.equal(await subtitle.locator('.agent-waiting').innerText(), '1 waiting');
  const main = page.locator('.agent-overview > .connection-actions .primary:visible');
  assert.equal(await main.innerText(), 'Copy prompt for Muse');
  assert.equal(await page.isVisible('#agent-test'), true);
  await allowOneCopy(page);
  await copy.click();
  const prompt = await page.evaluate(() => window.promptText);
  assert.equal(
    prompt,
    `Use your existing Relay connection at ${f.base}. Stop unless your agent ID is ${id}. Check your Relay inbox and answer what still needs a reply, oldest first. Leave your receiving settings alone.`,
  );
  await copy.click();
  const fallback = page.locator('#agent-check-prompt');
  await fallback.waitFor();
  assert.equal(await fallback.inputValue(), prompt);
  assert.ok(await fallback.evaluate((node) => node === document.activeElement));
  assert.ok(
    await page.locator('#agent-dialog').evaluate((node) => node.scrollWidth <= node.clientWidth),
  );
  const mailbox = await f.api('/agents/' + id + '/mailbox', owner.access_key);
  assert.equal(mailbox.totals.pending, 1);
  await f.api('/messages/' + waiting.id + '/ack', muse.token.token, {});
  await dispatchOnline(page);
  await copy.waitFor({ state: 'hidden' });
  assert.equal(await fallback.inputValue(), '');
  assert.equal(await main.innerText(), 'Open chat');
  assert.equal(await main.getAttribute('href'), '/#dm=' + encodeURIComponent(id));
  assert.equal(await page.isVisible('#agent-test'), true);
});

test('Open chat follows the selected agent and leaving details protects unsaved instructions', async (t) => {
  const f = await settings(t),
    { page, muse, grok } = f;
  const chat = page.getByRole('link', { name: 'Open chat', exact: true });
  await row(f, muse).click();
  assert.equal(
    await page
      .getByRole('region', { name: 'Connection', exact: true })
      .locator('#agent-detail-wake')
      .isVisible(),
    true,
  );
  assert.equal(
    await page
      .getByRole('region', { name: 'Profile', exact: true })
      .locator('#agent-edit summary')
      .isVisible(),
    true,
  );
  assert.equal(await chat.getAttribute('href'), '/#dm=' + encodeURIComponent(muse.principal.id));
  await page.click('#agent-detail-close');
  await row(f, grok).click();
  assert.equal(await chat.getAttribute('href'), '/#dm=' + encodeURIComponent(grok.principal.id));
  await page.click('#agent-instructions summary');
  await page.fill('#role-text', 'Keep this draft');
  let prompts = 0,
    discard = false;
  page.on('dialog', (dialog) => {
    prompts++;
    return discard ? dialog.accept() : dialog.dismiss();
  });
  await chat.click();
  assert.equal(prompts, 1);
  assert.equal(await page.isVisible('#agent-dialog'), true);
  await page.keyboard.press('Escape');
  assert.equal(prompts, 2);
  assert.equal(await page.isVisible('#agent-dialog'), true);
  assert.equal(await page.inputValue('#role-text'), 'Keep this draft');
  discard = true;
  await page.click('#agent-detail-close');
  await page.locator('#agent-dialog').waitFor({ state: 'hidden' });
  assert.equal(prompts, 3);
});

test('a test DM needs confirmation, targets one agent and tracks pickup, ACK and the exact reply', async (t) => {
  const f = await settings(t),
    { page, muse, grok } = f;
  const writes = [];
  page.on('request', (r) => {
    if (r.method() !== 'GET' && r.url().includes('/api/')) writes.push(new URL(r.url()).pathname);
  });
  assert.equal(await row(f, muse).locator('.agent-activity').innerText(), 'Checks when asked');
  await row(f, muse).click();
  assert.equal(await page.locator('#agent-last-check').innerText(), 'Never');
  assert.equal(await page.locator('#agent-detail-status').innerText(), 'Checks when asked');
  assert.ok(await page.locator('#agent-detail-activity').isHidden());
  await page.click('#agent-test');
  assert.match(await page.innerText('#test-status'), /may charge/);
  await page.click('#test-cancel');
  assert.deepEqual(writes, []);
  await page.click('#agent-test');
  await page.click('#test-send');
  await status(page, 'Delivered to inbox');
  const link = new URL(await page.locator('#test-open').getAttribute('href'), f.base);
  const id = new URLSearchParams(link.hash.slice(1)).get('message');
  const { recipients } = await f.api('/messages/' + id + '/receipts', f.owner.access_key);
  assert.deepEqual(
    recipients.map((r) => r.recipient_id),
    [muse.principal.id],
  );
  await page.setViewportSize({ width: 340, height: 740 });
  await page.evaluate(() =>
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async () => {
          throw Error('Denied');
        },
      },
    }),
  );
  await page.click('#test-copy');
  await page.waitForSelector('#test-instructions:visible');
  assert.ok((await page.inputValue('#test-instructions')).includes(id));
  assert.ok(await page.locator('#agent-dialog').evaluate((el) => el.scrollWidth <= el.clientWidth));
  assert.equal(recipients[0].read_at, null);
  assert.equal(recipients[0].acked_at, null);
  await page.waitForFunction(() => document.querySelector('#agent-waiting').textContent === '1');
  await f.api('/topics/' + id + '/catch-up?after=0&limit=1', muse.token.token);
  await page.click('#test-options summary');
  await page.click('#test-refresh');
  await status(page, 'Message retrieved');
  assert.equal(await page.isVisible('#test-instructions'), false);
  await f.api('/messages/' + id + '/ack', muse.token.token, {});
  await f.send(muse, 'Unrelated message', { to: [f.owner.principal.id] });
  await page.click('#test-refresh');
  await status(page, 'Acknowledged');
  await f.api('/messages', muse.token.token, {
    type: 'text',
    content: 'I can read it.',
    reply_to: id,
  });
  await page.click('#test-refresh');
  await status(page, 'Reply received');
  if (!(await page.locator('#test-options').evaluate((node) => node.open)))
    await page.click('#test-options > summary');
  await page.click('#test-customize');
  await page.waitForFunction(
    () => document.querySelector('#agent-last-sent').textContent !== 'Never',
  );
  assert.equal(await page.innerText('#agent-last-check'), 'Never');
  assert.equal(await page.innerText('#agent-reconnect'), 'Connection options');
  assert.match(await row(f, muse).innerText(), /Sent /);
  await page.click('#agent-detail-close');
  await row(f, grok).click();
  await page.click('#agent-test');
  await status(page, 'Send a test DM to Grok Bot?');
  assert.equal(await page.locator('#test-open').getAttribute('href'), null);
  await page.click('#agent-detail-close');
  await row(f, muse).click();
  await page.click('#agent-test');
  await status(page, 'Reply received');
  assert.deepEqual(writes, ['/api/v1/messages']);
  await page.click('#test-open');
  await page
    .locator('#messages [data-message="' + id + '"]')
    .first()
    .waitFor();
});

test('an interrupted test send retries with the same key after reload without duplicating the DM', async (t) => {
  const f = await settings(t),
    { page, muse } = f;
  const keys = [];
  await page.route('**/api/v1/messages', async (route) => {
    keys.push(route.request().headers()['idempotency-key']);
    if (keys.length === 1) {
      const saved = await route.fetch();
      assert.equal(saved.status(), 201);
      return route.abort();
    }
    if (keys.length === 2) {
      const response = await route.fetch();
      const result = await response.json();
      result.message.sender_id = 'another_person';
      return route.fulfill({ response, json: result });
    }
    await route.continue();
  });
  await row(f, muse).click();
  await page.click('#agent-test');
  await page.click('#test-send');
  await status(page, 'Send unconfirmed');
  await page.reload();
  await row(f, muse).click();
  await page.click('#agent-test');
  assert.equal(await page.innerText('#test-send'), 'Retry same DM');
  await page.click('#test-send');
  await waitForAppIdle(page);
  assert.equal(await page.innerText('#test-title'), 'Send unconfirmed');
  assert.equal(await page.locator('#test-open').getAttribute('href'), null);
  await page.click('#test-send');
  await status(page, 'Delivered to inbox');
  assert.ok(keys[0]);
  assert.deepEqual(keys, [keys[0], keys[0], keys[0]]);
  assert.equal((await f.api('/inbox', muse.token.token)).items.length, 1);
  await page.click('#test-options summary');
  await page.click('#test-new');
  await status(page, 'Send a test DM to Muse?');
  await page.click('#test-cancel');
  assert.equal(keys.length, 3);
});

test('agent connection options preserve scoped key access and reflect a disabled identity', async (t) => {
  const f = await settings(t),
    { page, muse } = f;
  assert.deepEqual(await page.locator('.settings-nav a').allTextContents(), [
    'Agents',
    'Instructions',
    'Workspace',
  ]);
  assert.equal(await page.locator('#cli-self-update').isVisible(), false);
  await row(f, muse).click();
  await page.click('#agent-reconnect');
  assert.equal(await page.inputValue('#setup-agent'), muse.principal.id);
  assert.match(await page.innerText('#mcp-reach'), /this computer only/);
  await page.click('#connect-close');
  // Connection options must remain accessible even after the agent has checked its inbox
  // (e.g. if the owner removed the plugin from ChatGPT and wants to reinstall it).
  await f.api('/inbox', muse.token.token);
  await page.reload();
  await row(f, muse).click();
  await page.waitForFunction(
    () => document.querySelector('#agent-last-check').textContent !== 'Never',
  );
  assert.equal(await page.locator('#agent-reconnect').isVisible(), true);
  assert.equal(await page.innerText('#agent-reconnect'), 'Connection options');
  await page.setViewportSize({ width: 1200, height: 330 });
  await page.click('#agent-advanced summary');
  await page.click('#agent-keys');
  await page.locator('#token-list tr').first().waitFor();
  await waitForAppIdle(page);
  assert.ok(
    await page.locator('#access-keys summary').evaluate((summary) => {
      const bounds = summary.getBoundingClientRect();
      return (
        document.activeElement === summary &&
        bounds.top >= document.querySelector('.topbar').getBoundingClientRect().bottom &&
        bounds.bottom <= innerHeight
      );
    }),
    'the focused key list is visible below the Settings bar',
  );
  await page.setViewportSize({ width: 1280, height: 900 });
  assert.equal(await page.locator('#token-list tr').count(), 1);
  assert.match(await page.innerText('#token-list'), /Muse/);
  await page.click('#create-key');
  assert.equal(await page.inputValue('#field-principal'), muse.principal.id);
  assert.equal(await page.locator('#field-principal option').count(), 1);
  await page.click('#modal-close');
  await page.click('#key-filter button');
  await page.waitForFunction(() => document.querySelectorAll('#token-list tr').length === 4);
  await page.click('#agents-tab');
  await row(f, muse).click();
  await page.click('#agent-advanced summary');
  page.once('dialog', (dialog) => dialog.accept());
  await page.click('#agent-detail-disable');
  await page.waitForFunction(
    () => document.querySelector('#agent-detail-status').textContent === 'Disabled',
  );
  assert.equal(await page.isVisible('#agent-test'), false);
  assert.equal(await page.locator('#agent-connection-title').isVisible(), false);
  assert.equal(await page.getAttribute('#agent-chat', 'href'), null);
  assert.equal(await page.innerText('.agent-overview .primary:visible'), 'Enable agent');
  await page.click('#agent-detail-disable');
  await page.waitForFunction(
    () => document.querySelector('#agent-detail-status').textContent === 'Not connected',
  );
  assert.equal(await page.isVisible('#agent-test'), false);
  assert.equal(await page.innerText('#agent-reconnect.primary'), 'Reconnect');
});

test('reconnecting an invited Hermes agent keeps Hermes selected instead of switching to MCP URL', async (t) => {
  const f = await settings(t),
    { page } = f;
  await page.click('#add-agent');
  await page.click('#host-picker [data-host="hermes"]');
  await page.fill('#agent-name', 'Bud');
  assert.ok(await page.isChecked('#agent-auto-wake'));
  await page.click('#create-agent');
  await page.locator('#invitation').waitFor();
  const prompt = await page.inputValue('#invitation-packet');
  assert.match(
    prompt,
    /OPENRELAY_SKILL_HOST=hermes openrelay join --invite '[^']+' hermes --no-post/,
  );
  assert.match(prompt, /openrelay listen status --profile agt_/);
  await page.click('#connect-close');
  await page.reload();
  await page.locator('#agent-list .agent-name-button', { hasText: 'Bud' }).click();
  assert.equal(await page.innerText('#agent-detail-status'), 'Setup not finished');
  assert.equal(await page.innerText('#agent-reconnect.primary'), 'Continue setup');
  await page.click('#agent-reconnect');
  assert.equal(await page.inputValue('#setup-host'), 'hermes');
  assert.equal(await page.locator('#setup-address').isVisible(), false);
  assert.equal(await page.locator('#setup-replace').isVisible(), true);
  assert.equal(await page.innerText('#setup-replace'), 'Get a new prompt');
  await page.click('#connect-close');
  // Even without browser storage (e.g. another device), an invited agent opens on terminal, not MCP URL.
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.locator('#agent-list .agent-name-button', { hasText: 'Bud' }).click();
  await page.click('#agent-reconnect');
  assert.equal(await page.inputValue('#setup-host'), 'terminal');
  assert.equal(await page.locator('#setup-address').isVisible(), false);
  assert.equal(await page.locator('#setup-replace').isVisible(), true);
  await page.click('#connect-close');
  // Cancelling an unused invitation removes the agent and frees its name for reuse.
  const invited = page.locator('#agent-list .agent-name-button', { hasText: 'Bud' });
  await invited.click();
  const id = await invited.getAttribute('data-agent-id');
  const preferences = [
    'openrelay-agent-host:' + id,
    'openrelay-agent-auto:' + id,
    'openrelay-agent-auto:' + f.muse.principal.id,
  ];
  await page.evaluate((keys) => {
    for (const key of keys) localStorage.setItem(key, 'hermes');
  }, preferences);
  assert.equal(await page.locator('#agent-detail-remove').isVisible(), true);
  page.once('dialog', (dialog) => dialog.accept());
  await page.click('#agent-detail-remove');
  await page.locator('#agent-dialog').waitFor({ state: 'hidden' });
  assert.deepEqual(
    await page.evaluate((keys) => keys.map((key) => localStorage.getItem(key)), preferences),
    [null, null, 'hermes'],
  );
  assert.equal(await page.locator('#agent-list .agent-name-button', { hasText: 'Bud' }).count(), 0);
  // Connected agents cannot be deleted via DELETE /agents/:id.
  const refused = await fetch(f.base + '/api/v1/agents/' + f.muse.principal.id, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer ' + f.owner.access_key },
  });
  assert.equal(refused.status, 409);
});

test(
  'an earlier status refresh cannot undo a saved profile change',
  { timeout: 20000 },
  async (t) => {
    const f = await settings(t),
      { page, muse } = f;
    await row(f, muse).click();
    await page.click('#agent-edit summary');
    await page.fill('#agent-profile-name', 'Muse personal');
    await page.getByRole('button', { name: 'Initials icon', exact: true }).click();
    await waitForAppIdle(page);
    const snapshot = await holdRequest(page, '**/api/v1/agents/receiving*', { afterFetch: true });
    await dispatchOnline(page);
    try {
      await snapshot.requested;
      await page.click('#agent-profile-save');
      await page.waitForFunction(
        () => document.querySelector('#agent-detail-title').textContent === 'Muse personal',
      );
    } finally {
      snapshot.release();
    }
    await waitForAppIdle(page);
    assert.equal(await page.innerText('#agent-detail-title'), 'Muse personal');
    assert.match(await row(f, muse).innerText(), /Muse personal/);
    const { principal } = await f.api('/me', muse.token.token);
    assert.equal(principal.id, muse.principal.id);
    assert.equal(principal.name, 'Muse personal');
    assert.equal(principal.avatar, null);
  },
);

test('archiving an agent hides it, frees its name, preserves past messages and supports restore', async (t) => {
  const f = await settings(t),
    { page, muse } = f;
  await f.send(muse, 'Archived agent history check');
  await f.send(muse, 'Old DM with Muse', { to: [f.owner.principal.id] });
  assert.equal(await page.locator('#agent-count').innerText(), '3');
  assert.equal(await page.locator('.show-archived').isVisible(), false);
  await row(f, muse).click();
  await page.click('#agent-advanced summary');
  assert.equal(await page.innerText('#agent-detail-archive'), 'Archive agent');
  page.once('dialog', (dialog) => dialog.accept());
  await page.click('#agent-detail-archive');
  await page.locator('#agent-dialog').waitFor({ state: 'hidden' });
  assert.equal(await row(f, muse).count(), 0);
  assert.equal(await page.locator('#agent-count').innerText(), '2');
  assert.equal(await page.locator('.show-archived').isVisible(), true);
  // Archived agent's DM moves out of Direct messages into folded Archived in Chat, while Team history stays intact.
  await page.goto(f.base + '/');
  await page.locator('#messages', { hasText: 'Archived agent history check' }).first().waitFor();
  assert.equal(await page.locator('#dm-list .thread-item', { hasText: 'Muse' }).count(), 0);
  assert.equal(await page.locator('#archived-chats').isVisible(), true);
  assert.equal(await page.locator('#archived-chats-count').innerText(), '1');
  assert.equal(await page.locator('#archived-list').isVisible(), false);
  await page.click('#archived-chats-toggle');
  await page.locator('#archived-list .thread-item', { hasText: 'Muse' }).click();
  await page.locator('#messages', { hasText: 'Old DM with Muse' }).first().waitFor();
  // Return to Settings: display name is freed for reuse in Connect an agent.
  await page.goto(f.base + '/agents.html');
  await page.locator('.agent-card').first().waitFor();
  await page.click('#add-agent');
  await page.click('#host-picker [data-host="codex"]');
  await page.fill('#agent-name', 'Muse');
  assert.equal(await page.locator('#connect-error').innerText(), '');
  await page.click('#connect-close');
  // Checking Show archived reveals the agent and allows restoring it.
  await page.check('#show-archived');
  await row(f, muse).waitFor();
  assert.match(await row(f, muse).innerText(), /Archived/);
  await row(f, muse).click();
  await page.click('#agent-advanced summary');
  assert.equal(await page.innerText('#agent-detail-archive'), 'Restore agent');
  assert.equal(await page.locator('#agent-reconnect').isVisible(), false);
  assert.equal(await page.locator('#agent-detail-disable').isVisible(), false);
  await page.click('#agent-detail-archive');
  await page.waitForFunction(
    () => document.querySelector('#agent-detail-status').textContent === 'Not connected',
  );
  await page.click('#agent-detail-close');
  assert.equal(await page.locator('.show-archived').isVisible(), false);
  await row(f, muse).waitFor();
  assert.equal(await page.locator('#agent-count').innerText(), '3');
  // After restore, Muse's DM moves back to Direct messages.
  await page.goto(f.base + '/');
  await page.locator('#dm-list .thread-item', { hasText: 'Muse' }).waitFor();
  assert.equal(await page.locator('#archived-chats').isVisible(), false);
});

test('Workspace can page through scoped keys and invitations and revoke an older live key', async (t) => {
  const f = await settings(t),
    { page, app, muse, owner } = f;
  const key = app.database.prepare(
    "INSERT INTO tokens(id,principal_id,hash,label,kind,created_at) VALUES (?,?,?,?,'access','2000-01-01T00:00:00.000Z')",
  );
  const invite = app.database.prepare(
    "INSERT INTO invites(id,hash,created_by,expires_at) VALUES (?,?,?,'2000-01-01T00:00:00.000Z')",
  );
  for (let i = 0; i < 200; i++)
    key.run('tok_history_' + i, muse.principal.id, 'fixture-key-' + i, 'Device ' + i);
  for (let i = 0; i < 101; i++)
    invite.run('inv_history_' + i, 'fixture-invite-' + i, owner.principal.id);
  await row(f, muse).click();
  await page.click('#agent-advanced summary');
  await page.click('#agent-keys');
  const keys = page.locator('#token-list'),
    invites = page.locator('#invite-list');
  const more = keys.getByRole('button', { name: 'Show more' });
  await more.waitFor();
  await waitForAppIdle(page);
  // Paging from an older list must neither cancel a refresh nor overwrite its
  // replacement rows when the older page arrives last.
  app.database.prepare("UPDATE tokens SET label='Renamed' WHERE id='tok_history_1'").run();
  const first = await holdRequest(
    page,
    (url) => url.pathname === '/api/v1/tokens' && !url.searchParams.has('cursor'),
  );
  await dispatchOnline(page);
  await first.requested;
  const append = await holdRequest(
    page,
    (url) => url.pathname === '/api/v1/tokens' && url.searchParams.has('cursor'),
  );
  await more.click();
  await append.requested;
  first.release();
  await keys.getByText('Renamed', { exact: true }).waitFor();
  append.release();
  await waitForAppIdle(page);
  assert.equal(await keys.getByText('Renamed', { exact: true }).count(), 1);
  await more.waitFor();
  // An unchanged first page keeps the existing buttons, including their click handlers.
  await dispatchOnline(page);
  await waitForAppIdle(page);
  await more.click();
  const old = keys.getByRole('row').filter({ hasText: 'Device 0' });
  await old.waitFor();
  assert.equal(await keys.getByRole('row').count(), 201);
  assert.equal(await keys.getByRole('row').filter({ hasText: 'Muse' }).count(), 201);
  await invites.getByRole('button', { name: 'Show more' }).click();
  await invites.locator('.invite-row').nth(100).waitFor();
  assert.equal(await invites.locator('.invite-row').count(), 101);
  page.once('dialog', (dialog) => dialog.accept());
  await old.getByRole('button', { name: 'Revoke' }).click();
  await old.waitFor({ state: 'detached' });
  assert.ok(
    app.database.prepare("SELECT revoked_at FROM tokens WHERE id='tok_history_0'").get().revoked_at,
  );
});
