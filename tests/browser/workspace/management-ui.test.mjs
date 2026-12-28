import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captureProof, assertNoHorizontalOverflow } from '../../helpers/browser.mjs';
import {
  routeOnce,
  browserTest,
  holdRequest,
  nativeBrowserFixture as fixture,
  waitForAppIdle,
  dispatchOnline,
} from '../../helpers/native-browser.mjs';

browserTest(
  'signed-out saved wake links keep their agent through login; saved native webhook survives reload',
  { timeout: 60000 },
  async ({ page, owner, muse, base }) => {
    await page.goto(base + '/manage.html#wake-agent=' + muse.principal.id);
    await page.locator('#onboarding[data-mode="login"]').waitFor();
    await page.locator('#auth-key').fill(owner.access_key);
    await page.locator('#auth-submit').click();
    await page.locator('#wake-dialog').waitFor({ state: 'visible' });
    assert.equal(new URL(page.url()).pathname, '/agents.html');
    assert.equal(await page.locator('#wake-agent-name').innerText(), 'Muse');
    await page.locator('#wake-method').selectOption('grok');
    await page.locator('#wake-url').fill('https://api2.cursor.sh/automations/webhook/fixture');
    await page.locator('#wake-token').fill('fixture-private-sender-key');
    // Reopen while the list still shows the previous connection method.
    const summary = await holdRequest(page, '**/api/v1/agents/receiving*');
    await page.locator('#wake-save').click();
    await summary.requested;
    await page.waitForFunction(
      () => document.querySelector('#wake-state').textContent === 'Connected',
    );
    assert.equal(await page.locator('#wake-token').inputValue(), '');
    assert.equal(await page.locator('#wake-url').inputValue(), '');
    await page.goto(base + '/agents.html#wake-agent=' + muse.principal.id);
    await page.locator('#wake-dialog').waitFor({ state: 'visible' });
    summary.release();
    await page.waitForFunction(
      () => document.querySelector('#wake-state').textContent === 'Connected',
    );
    assert.equal(await page.locator('#wake-method').inputValue(), 'grok');
    assert.equal(await page.locator('#wake-save').innerText(), 'Replace connection');
    assert.equal(await page.locator('#wake-token').inputValue(), '');
    assert.ok(!(await page.content()).includes('fixture-private-sender-key'));
  },
);

browserTest(
  'advanced settings preserve access controls and use the main chat without loading legacy history',
  { timeout: 60000 },
  async ({ page, owner, muse, base }) => {
    const fetched = [];
    page.on('request', (request) => {
      if (request.url().includes('/api/v1/')) fetched.push(new URL(request.url()).pathname);
    });
    await page.goto(base + '/manage.html#access_key=' + owner.access_key);
    await page.locator('#access').waitFor();
    await waitForAppIdle(page);
    assert.equal(
      new URL(page.url()).pathname + new URL(page.url()).hash,
      '/agents.html#access',
      'signing in opens Settings → Workspace',
    );
    assert.equal(await page.locator('#access').getAttribute('aria-label'), 'Workspace');
    assert.equal(await page.locator('#access-tab').getAttribute('aria-current'), 'page');
    assert.equal(await page.locator('#compose-form,#message-list,#conversations').count(), 0);
    assert.ok(
      !fetched.some((path) => path === '/api/v1/threads' || path.startsWith('/api/v1/threads/')),
    );
    await page.locator('.access-keys summary').click();
    await page.locator('#create-key').click();
    const label = page.getByLabel('Key label');
    await label.fill('k'.repeat(120));
    assert.equal(await label.inputValue(), 'k'.repeat(80));
    await page.locator('#modal-submit').click();
    await page.waitForFunction(
      () => document.querySelector('#modal-title').textContent === 'Save your new key',
    );
    assert.match(await page.getByLabel('Access key', { exact: true }).inputValue(), /^agt_\S+$/);
    await page.locator('#modal-submit').click();
    await page.locator('#token-list', { hasText: 'k'.repeat(80) }).waitFor();
    assert.equal(
      await page.locator('#principal-grid .principal-card').count(),
      0,
      'agent profiles have a single home in Agents',
    );
    assert.equal(await page.locator('#no-people').isVisible(), true);
    assert.equal(
      await page.getByRole('button', { name: 'Invite a person', exact: true }).isVisible(),
      true,
    );
    await page.setViewportSize({ width: 390, height: 844 });

    await captureProof(page, 'management/access-mobile.png');
    await assertNoHorizontalOverflow(page);
    await page.goto(base + '/manage.html#agent=' + muse.principal.id);
    await page.locator('#agent-dialog').waitFor();
    assert.equal(new URL(page.url()).pathname, '/agents.html');
  },
);

browserTest(
  'diagnostics show native wake connections, keep observation read-only, and open legacy DM reply context inline',
  { timeout: 60000 },
  async ({ page, owner, muse, grok, base, send, api }) => {
    // Configure an empty inbox: no real callback or agent model is used.
    const configured = await fetch(base + '/api/v1/agents/' + muse.principal.id + '/native-wake', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + owner.access_key,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        provider: 'grokbot',
        url: 'https://api2.cursor.sh/automations/webhook/diagnostics-fixture',
        token: 'fixture-only',
      }),
    });
    assert.equal(configured.status, 200);
    const root = await send(owner, 'Question with a private reply', {
      to: [grok.principal.id],
    });
    const reply = await send(owner, 'Pending reply hidden under its root', {
      thread_id: root.thread_id,
      reply_to: root.id,
    });
    await api('/messages/' + root.id + '/ack', grok.token.token, {});
    const info = await api('/agents/receiving', owner.access_key);
    assert.equal(
      info.items.find((item) => item.id === grok.principal.id).oldest_pending.topic_root_id,
      root.id,
    );
    const mailbox = await api('/agents/' + grok.principal.id + '/mailbox', owner.access_key);
    assert.equal(mailbox.items[0].topic_root_id, root.id);
    await page.goto(base + '/manage.html#access_key=' + owner.access_key);
    await page.locator('#access').waitFor();
    await waitForAppIdle(page);
    const writes = [];
    page.on('request', (request) => {
      if (request.method() !== 'GET' && request.url().includes('/api/v1/'))
        writes.push(request.url());
    });
    await page.locator('#agents-tab').click();
    await page.locator('#agents-section a[href="#receiving"]').click();
    const museRow = page.locator(`[data-agent-id="${muse.principal.id}"]`);
    await museRow.locator('.agent-diagnostics').waitFor();
    assert.match(await museRow.innerText(), /Notified automatically/);
    assert.match(await museRow.innerText(), /Routine · Connected/);
    assert.doesNotMatch(await museRow.innerText(), /Not supported/);
    const grokRow = page.locator(`[data-agent-id="${grok.principal.id}"]`);
    assert.match(await grokRow.innerText(), /1 waiting since /);
    await museRow.click();
    assert.equal(await page.locator('#agent-detail-activity').innerText(), 'Routine');
    assert.equal(await page.locator('#agent-open-waiting').isHidden(), true);
    assert.doesNotMatch(await page.locator('#agent-dialog').innerText(), /Not reported/);
    await page.setViewportSize({ width: 390, height: 844 });
    await captureProof(page, 'management/diagnostics-mobile.png');
    await assertNoHorizontalOverflow(page);
    assert.equal(
      await page.locator('#agent-dialog').evaluate((el) => getComputedStyle(el).backgroundColor),
      'rgb(255, 255, 255)',
    );
    await page.locator('#agent-detail-close').click();
    await grokRow.click();
    await page.locator('#agent-advanced summary').click();
    assert.equal(await page.locator('#agent-open-waiting').isVisible(), true);
    await page.locator('#agent-mailbox').click();
    await page.locator('[data-mailbox-message="' + reply.id + '"]').click();
    // Leaving diagnostics must close the reader, including when a search is pending.
    const search = page.getByRole('searchbox', {
      name: 'Search messages, people or conversations',
    });
    await search.fill('no matching message');
    await page.locator('#agents-tab').click();
    await page.locator('#agents-section a[href="#receiving"]').click();
    const mailboxLink = page.locator('[data-mailbox-agent="' + grok.principal.id + '"]');
    await mailboxLink.waitFor();
    assert.equal(await page.locator('.agent-mailbox').isHidden(), true);
    await mailboxLink.click();
    assert.equal(await search.inputValue(), '');
    const acknowledged = page.locator('[data-mailbox-status="acked"]');
    await acknowledged.click();
    await page.locator('[data-mailbox-message="' + root.id + '"]').waitFor();
    assert.match(await acknowledged.innerText(), /Cleared/);
    assert.equal(await acknowledged.getAttribute('aria-pressed'), 'true');
    assert.ok(await acknowledged.evaluate((node) => node === document.activeElement));
    await page.locator('[data-mailbox-status="all"]').click();
    await page.locator('[data-mailbox-message="' + reply.id + '"]').click();
    assert.deepEqual(
      writes,
      [],
      'inspection never marks messages seen, acknowledges, or wakes an agent',
    );
    await page
      .locator('.mailbox-reader-footer')
      .getByRole('link', { name: 'Open conversation', exact: true })
      .click();
    await page.locator('#messages .message[data-message="' + reply.id + '"]').waitFor();
    assert.equal(await page.locator('#topic-panel').isHidden(), true);
    assert.equal(
      new URLSearchParams(new URL(page.url()).hash.slice(1)).get('thread'),
      root.thread_id,
    );
  },
);

browserTest(
  'agent details open a read-only mailbox with human previews and original structured content',
  async ({ page, base, owner, muse, signIn, api }) => {
    const id = muse.principal.id;
    const { task } = await api('/tasks', owner.access_key, {
      title: 'Review a private document',
      requested_to: id,
    });
    const data = { title: 'Notes for <b>review</b>', value: 7 };
    await api('/messages', owner.access_key, { type: 'json', content: data, to: [id] });
    await signIn();
    await page.setViewportSize({ width: 320, height: 680 });
    await page.goto(base + '/agents.html');
    const row = page.locator(`[data-agent-id="${id}"]`);
    await row.waitFor();
    assert.equal(await row.locator('.agent-activity').innerText(), 'Checks when asked · 2 waiting');
    await row.press('Enter');
    const mailbox = page.locator('#agent-mailbox');
    assert.equal(await mailbox.innerText(), '2 waiting');
    const unexpected = [];
    page.on('request', (r) => {
      const path = new URL(r.url()).pathname;
      if (path.startsWith('/api/v1/') && (r.method() !== 'GET' || path.includes('/tasks')))
        unexpected.push(path);
    });
    await mailbox.press('Enter');
    const rows = page.locator('.mailbox-message');
    await rows.nth(1).waitFor();
    assert.match(await page.innerText('[data-mailbox-status="pending"]'), /Waiting/);
    assert.deepEqual(await rows.locator('.mailbox-preview').allTextContents(), [
      data.title,
      'Requested a task',
    ]);
    assert.equal(await rows.locator('b').count(), 0);
    await rows.nth(1).click();
    assert.equal(await page.innerText('.mailbox-reader .mailbox-badge'), 'Waiting');
    assert.equal(await page.locator('.mailbox-body').innerText(), 'Requested a task');
    assert.equal(await page.locator('.mailbox-original pre').isHidden(), true);
    await page.locator('.mailbox-original summary').click();
    assert.equal(
      JSON.parse(await page.locator('.mailbox-original pre').innerText()).task_id,
      task.id,
    );
    await assertNoHorizontalOverflow(page);
    await page.locator('.mailbox-back').press('Enter');
    await mailbox.waitFor();
    assert.ok(await mailbox.evaluate((node) => node === document.activeElement));
    assert.deepEqual(unexpected, []);
    assert.equal((await api('/agents/' + id + '/mailbox', owner.access_key)).totals.pending, 2);
  },
);

browserTest(
  'mailbox selection and older pages keep existing rows, while a refresh updates delivery status',
  async ({ page, base, owner, muse, send, signIn, api }) => {
    const id = muse.principal.id;
    for (let i = 0; i < 31; i++) await send(owner, 'Delivery ' + i, { to: [id] });
    await signIn();
    await page.goto(base + '/agents.html#receiving');
    await page.locator(`[data-mailbox-agent="${id}"]`).click();
    const rows = page.locator('.mailbox-message');
    await rows.nth(29).waitFor();
    const original = await page
      .locator('.mailbox-messages')
      .evaluateHandle((list) => [...list.children]);
    await rows.first().click();
    const body = page.locator('.mailbox-body');
    assert.equal(await body.innerText(), 'Delivery 30');
    assert.equal(await rows.first().getAttribute('aria-pressed'), 'true');
    const reading = await body.elementHandle();
    await page.locator('.mailbox-more').click();
    assert.match(await rows.nth(30).innerText(), /Delivery 0/);
    assert.ok(await reading.evaluate((node) => node.isConnected));
    await rows.nth(1).click();
    assert.equal(await rows.first().getAttribute('aria-pressed'), 'false');
    assert.equal(await body.innerText(), 'Delivery 29');
    await page.locator('.mailbox-reader-back').click();
    assert.ok(await original.evaluate((nodes) => nodes.every((row) => row.isConnected)));
    assert.ok(await rows.nth(1).evaluate((row) => row === document.activeElement));
    await rows.first().click();
    const message = await rows.first().getAttribute('data-mailbox-message');
    await api('/messages/' + message + '/ack', muse.token.token, {});
    await page.locator('#mailbox-refresh').click();
    await body.waitFor({ state: 'detached' });
    assert.equal(await rows.count(), 30);
    assert.match(await rows.first().innerText(), /Delivery 29/);
  },
);

browserTest(
  'diagnostics revalidate the displayed snapshot and recover with a full list after a dropped refresh',
  { timeout: 30000 },
  async ({ page, base, owner, muse, send, signIn }) => {
    await signIn();
    const endpoint = '**/api/v1/agents/receiving*';
    const refresh = page.locator('#receiving-refresh');
    const warning = page.locator('.receiving-error');
    const next = () => page.waitForResponse(endpoint).then((response) => response.json());
    async function reload() {
      const response = next();
      await refresh.click();
      const snapshot = await response;
      await waitForAppIdle(page);
      return snapshot;
    }
    const first = next();
    await page.goto(base + '/agents.html#receiving');
    const initial = await first;
    await waitForAppIdle(page);
    const same = await reload();
    assert.equal(same.unchanged, true);
    assert.equal(same.items_version, initial.items_version);
    assert.equal(same.items, undefined);
    assert.ok(Date.parse(same.observed_at) > Date.parse(initial.observed_at));
    assert.equal(await page.locator('#agent-list [data-agent-id]').count(), initial.items.length);

    await send(owner, 'One pending delivery', { to: [muse.principal.id] });
    const changed = await reload();
    assert.notEqual(changed.items_version, initial.items_version);
    assert.equal(changed.items.find((agent) => agent.id === muse.principal.id).pending_count, 1);
    assert.match(
      await page.locator(`[data-agent-id="${muse.principal.id}"] .agent-activity`).innerText(),
      /1 waiting/,
    );

    const held = await holdRequest(page, endpoint, { afterFetch: true });
    await refresh.click();
    try {
      assert.equal((await (await held.requested).json()).unchanged, true);
      await page.context().setOffline(true);
      await warning.waitFor();
    } finally {
      held.release();
    }
    await waitForAppIdle(page);
    assert.match(await page.innerText('#agent-list'), /Status unavailable/);
    const resumed = next();
    await page.context().setOffline(false);
    assert.deepEqual((await resumed).items, changed.items);
    await warning.waitFor({ state: 'hidden' });
    await waitForAppIdle(page);

    await routeOnce(page, endpoint, (route) => route.abort('connectionreset'));
    await refresh.click();
    await warning.waitFor();
    assert.match(await page.innerText('#agent-list'), /Status unavailable/);
    assert.deepEqual((await reload()).items, changed.items);
    assert.equal(await warning.isHidden(), true);
    assert.doesNotMatch(await page.innerText('#agent-list'), /Status unavailable/);
  },
);

browserTest(
  'a different signed-in person cannot revalidate or retain owner diagnostics',
  { timeout: 30000 },
  async ({ page, base, owner, api, signIn }) => {
    await signIn();
    await page.goto(base + '/agents.html#receiving');
    await page.locator('#agent-list [data-agent-id]').first().waitFor();
    await waitForAppIdle(page);
    const { invite } = await api('/invites', owner.access_key, {});
    const human = await api('/invites/redeem', null, { code: invite.code, name: 'Another viewer' });
    const session = await page.request.post(base + '/api/v1/session', {
      headers: { Origin: base },
      data: { access_key: human.access_key },
    });
    assert.equal(session.status(), 200);
    const denied = page.waitForResponse('**/api/v1/agents/receiving*');
    await page.locator('#receiving-refresh').click();
    assert.equal((await denied).status(), 403);
    await page.locator('#instructions').waitFor();
    assert.equal(await page.locator('#agent-list [data-agent-id]').count(), 0);
    assert.equal(await page.locator('#agents-tab').isHidden(), true);
  },
);

browserTest(
  'diagnostics controls keep keyboard focus across a background refresh',
  { timeout: 60000 },
  async ({ page, owner, muse, base }) => {
    await page.goto(base + '/manage.html#access_key=' + owner.access_key);
    await page.locator('#access').waitFor();
    await waitForAppIdle(page);
    await page.locator('#agents-tab').click();
    await page.locator('#agents-section a[href="#receiving"]').click();
    const name = page.locator('[data-agent-id="' + muse.principal.id + '"]'),
      detail = page.locator('#agent-dialog');
    await name.waitFor();
    await waitForAppIdle(page);
    let calls = 0;
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/v1/agents/receiving') calls++;
    });
    /** Focuses a control, refreshes the diagnostics in the background, and checks the focus stayed. */
    async function keepsFocus(control, label) {
      const before = calls;
      await control.focus();
      const refreshed = page.waitForResponse(
        (response) => new URL(response.url()).pathname === '/api/v1/agents/receiving',
      );
      await dispatchOnline(page);
      await refreshed;
      await waitForAppIdle(page);
      assert.equal(calls - before, 1, 'one status request for both Settings views');
      assert.ok(await control.evaluate((node) => node === document.activeElement), label);
    }
    await keepsFocus(page.locator('[data-receiving-filter="all"]'), 'the active filter');
    await keepsFocus(name, 'the agent name');
    await keepsFocus(
      page.locator('[data-mailbox-agent="' + muse.principal.id + '"]'),
      'the row’s View mailbox',
    );
    await name.click();
    await detail.waitFor();
    await keepsFocus(
      detail.getByRole('button', { name: /^View mailbox,/ }),
      'the details’ View mailbox',
    );
    await keepsFocus(
      detail.getByRole('button', { name: 'Automatic notifications', exact: true }),
      'the details’ Automatic notifications',
    );
    await detail.locator('#agent-detail-wake').click();
    await page.locator('#wake-dialog').waitFor();
    assert.equal(await page.locator('#wake-agent-name').innerText(), 'Muse');
  },
);

test('two clicks while creating a private invite issue only one link', async (t) => {
  const { page, base, owner } = await fixture(t);
  await page.goto(base + '/manage.html#access_key=' + owner.access_key);
  await page.locator('#invite-human').waitFor();
  await waitForAppIdle(page);
  let invites = 0;
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith('/invites')) invites++;
  });
  await page.locator('#invite-human').evaluate((button) => {
    button.click();
    button.click();
  });
  await page.getByLabel('Invitation link').waitFor();
  await waitForAppIdle(page);
  assert.equal(invites, 1);
});
