import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captureProof, assertNoHorizontalOverflow } from '../../helpers/browser.mjs';
import {
  routeOnce,
  dispatchOnline,
  nativeBrowserFixture,
  waitForAppIdle,
} from '../../helpers/native-browser.mjs';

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
  const { page, base: origin } = await nativeBrowserFixture(t, {
    initialize: false,
    pageOptions: { viewport: { width: 1280, height: 1000 } },
  });
  await page.route('**/api/v1/**', async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const method = request.method();
    requests.push({ path: pathname, method });
    const data = request.postDataJSON() || {};
    const finish = (json, status = 200) => route.fulfill({ status, json });
    if (method !== 'GET') mutations.push({ path: pathname, method, data });
    if (pathname === '/api/v1/me') return finish({ principal });
    if (pathname === '/api/v1/principals') return finish({ items: people });
    if (pathname === '/api/v1/coordination') return finish(policy);
    if (pathname === '/api/v1/coordination/version') return finish({ version: policy.version });
    if (pathname === '/api/v1/agents/receiving')
      return finish({
        observed_at: new Date().toISOString(),
        items: people.map((p) => ({
          ...p,
          pending_count: 2,
          oldest_pending: {
            id: 'm_fixture',
            thread_id: 'thr_team',
            created_at: '2026-06-15T12:00:00Z',
          },
          native_wake: native.get(p.id),
          event_wake: events.get(p.id),
        })),
      });
    const wake = /^\/api\/v1\/agents\/(muse|work)\/(native-wake|event-wake)(\/retry)?$/.exec(
      pathname,
    );
    if (wake) {
      const [, id, kind, retry] = wake,
        source = kind === 'native-wake' ? native : events;
      let current = source.get(id);
      if (principal.kind !== 'owner') return finish({ error: { message: 'Owner only.' } }, 403);
      if (method === 'PUT') {
        if (failSave) return finish({ error: { message: 'Fixture connection rejected.' } }, 400);
        assert.equal(kind, 'native-wake');
        assert.ok(['grokbot', 'claude', 'webhook'].includes(data.provider));
        current = {
          ...current,
          provider: data.provider,
          configured: true,
          state: 'queued',
          manual_retry_available: false,
        };
      } else if (method === 'DELETE') {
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
      } else if (retry && method === 'POST') {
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
  });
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

test('waiting agents offer a repair or their conversation before another test message', async (t) => {
  const { page, native, start, mutations } = await fixture(t);
  native.set('muse', { ...native.get('muse'), configured: true, state: 'failed' });
  native.set('work', { ...native.get('work'), configured: true, state: 'accepted' });
  await start();
  await page.locator('[data-agent-id="muse"]').click();
  const action = page.locator('.agent-overview > .connection-actions .primary:visible');
  assert.equal(await action.innerText(), 'Fix notifications');
  assert.equal(await page.innerText('#agent-check'), 'Copy prompt for Muse');
  await action.click();
  await page.locator('#wake-dialog').waitFor();
  assert.equal(await page.innerText('#wake-title'), 'Automatic notifications for Muse');
  await page.click('#wake-close');
  await page.click('#agent-detail-close');
  await page.locator('[data-agent-id="work"]').click();
  assert.equal(await action.innerText(), 'Open waiting conversation');
  assert.equal(await page.innerText('#agent-detail-wake'), 'Automatic notifications');
  assert.equal(await page.isVisible('#agent-check'), false);
  assert.equal(await page.isVisible('#agent-test'), true);
  assert.equal(mutations.length, 0);
});

test('diagnostic actions and mailbox filters fit their pane on touch screens', async (t) => {
  const { page, base, signIn, muse, owner, send } = await nativeBrowserFixture(t, {
    pageOptions: { viewport: { width: 840, height: 669 }, hasTouch: true, isMobile: true },
  });
  await send(owner, 'Review this message.', { to: [muse.principal.id] });
  await signIn();
  await page.goto(base + '/agents.html#receiving');
  const mailbox = page.locator(`[data-mailbox-agent="${muse.principal.id}"]`);
  await mailbox.waitFor();
  await page.evaluate(() => document.fonts.ready);
  const fits = async (selector) => {
    const overflow = await page.locator(selector).evaluate((el) => el.scrollWidth - el.clientWidth);
    assert.ok(overflow <= 1, selector + ' overflows by ' + overflow + 'px');
  };
  await fits('#agent-list');
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.locator(`[data-agent-id="${muse.principal.id}"]`).click();
  await page.locator('#agent-dialog').waitFor();
  await fits('#agent-dialog');
  await page.setViewportSize({ width: 320, height: 680 });
  await fits('#agent-dialog');
  await page.locator('#agent-detail-close').click();
  await fits('#agent-list');
  await fits('.receiving-filters');
  await mailbox.click();
  await page.locator('.mailbox-message').first().waitFor();
  await fits('.mailbox-tabs');
  await fits('.mailbox-toolbar');
});

test('opening diagnostics moves focus to the detail once and closing returns to the row', async (t) => {
  const { page, origin } = await fixture(t);
  await page.setViewportSize({ width: 840, height: 400 });
  await page.goto(origin + '/agents.html#receiving');
  const row = page.locator('[data-agent-id="work"]');
  const close = page.getByRole('button', { name: 'Close agent details' });
  const mailbox = page.locator('#agent-mailbox');
  const focused = async (control) => {
    assert.ok(
      await control.evaluate((el) => {
        const { top, bottom } = el.getBoundingClientRect();
        return el === document.activeElement && top >= 0 && bottom <= innerHeight + 1;
      }),
      String(control) + ' should have visible focus',
    );
  };
  await row.waitFor();
  await waitForAppIdle(page);
  await row.press('Enter');
  await focused(close);
  await mailbox.focus();
  const offset = await page.evaluate(() => scrollY);
  const refreshed = page.waitForResponse('**/api/v1/agents/receiving*');
  await dispatchOnline(page);
  await refreshed;
  await waitForAppIdle(page);
  await focused(mailbox);
  assert.equal(await page.evaluate(() => scrollY), offset);
  await close.press('Enter');
  // The dialog's queued close event restores focus to the refreshed row.
  await page.locator('[data-agent-id="work"]:focus').waitFor();
  await focused(row);
  const disabled = page.locator('[data-receiving-filter="disabled"]');
  await disabled.click();
  await focused(disabled);
  assert.equal(await row.isHidden(), true);
  assert.equal(await page.locator('.receiving-empty').isVisible(), true);
});

test('closing details returns to the active filter when a message stops waiting', async (t) => {
  const { page, base, signIn, muse, owner, send, api } = await nativeBrowserFixture(t);
  const id = muse.principal.id;
  const message = await send(owner, 'Please review', { to: [id] });
  await signIn();
  await page.goto(base + '/agents.html#receiving');
  const waiting = page.locator('[data-receiving-filter="attention"]');
  await waiting.click();
  const row = page.locator(`[data-agent-id="${id}"]`);
  await row.press('Enter');
  await api('/messages/' + message.id + '/ack', muse.token.token, {});
  await dispatchOnline(page);
  await row.waitFor({ state: 'detached' });
  await page.locator('#agent-detail-close').press('Enter');
  await page.locator('[data-receiving-filter="attention"]:focus').waitFor();
});

test(
  'wake settings separate host capabilities, keep credentials private, and request checks only explicitly',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await f.start();
    await page
      .locator('[data-agent-id="muse"] .agent-activity')
      .filter({ hasText: '2 waiting' })
      .waitFor();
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
    assert.match(instructions, /For setup only, call get_context/);
    assert.match(instructions, /attention_only:true/);
    assert.match(instructions, /managed:true/);
    assert.match(instructions, /claim_delivery/);
    assert.match(instructions, /new_attention:true/);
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
    assert.match(await page.innerText('#wake-behavior'), /Inbox check queued/);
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
    assert.equal(await page.innerText('#wake-behavior'), 'Automatic notifications are on.');
    assert.equal(await page.locator('#wake-retry').isDisabled(), true);
    await page.locator('#wake-remove').click();
    await page.waitForFunction(() => document.querySelector('#wake-remove').hidden);
    assert.match(await page.locator('#wake-state').innerText(), /^Not connected/);
    assert.equal(await page.innerText('#wake-behavior'), 'Messages wait for the next check.');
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
    await assertNoHorizontalOverflow(page);
    assert.equal(
      await page.locator('#wake-dialog').evaluate((el) => el.scrollWidth > el.clientWidth),
      false,
    );

    await captureProof(page, 'wake/wake-mobile.png');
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
  },
);

test(
  'diagnostics share the Settings refresh, pause offline and back off on failure',
  { timeout: 30000 },
  async (t) => {
    const { page, origin, requests } = await fixture(t);
    const calls = () => requests.filter((r) => r.path.endsWith('/agents/receiving')).length;
    const refresh = page.locator('#receiving-refresh'),
      warning = page.locator('.receiving-error');
    await page.clock.install({ time: new Date('2026-12-01T12:00:00Z') });
    await page.clock.pauseAt(new Date('2026-12-01T12:00:01Z'));
    await page.goto(origin + '/agents.html#receiving');
    await page.locator('[data-agent-id="muse"]').waitFor();
    await waitForAppIdle(page);
    assert.equal(calls(), 1);
    await routeOnce(page, '**/agents/receiving*', (route) =>
      route.fulfill({ status: 503, json: {} }),
    );
    await page.clock.fastForward(15000);
    await warning.waitFor();
    await waitForAppIdle(page);
    assert.match(await page.innerText('#agent-list'), /Status unavailable/);
    await page.clock.fastForward(29999);
    assert.equal(calls(), 1);
    await page.clock.fastForward(1);
    await warning.waitFor({ state: 'hidden' });
    await waitForAppIdle(page);
    assert.equal(calls(), 2);
    await page.context().setOffline(true);
    await warning.waitFor();
    await page.clock.fastForward(300000);
    assert.equal(calls(), 2);
    await page.context().setOffline(false);
    await warning.waitFor({ state: 'hidden' });
    await waitForAppIdle(page);
    assert.equal(calls(), 3);
    await page.locator('#receiving-refresh:not([disabled])').waitFor();
    const manual = page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/v1/agents/receiving',
    );
    await refresh.evaluate((button) => button.click());
    await manual;
    await waitForAppIdle(page);
    assert.equal(calls(), 4);
  },
);

test(
  'non-owner settings remain read-only without wake controls or background mutations',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    f.setPrincipal({ id: 'agent', kind: 'agent', name: 'Agent' });
    await f.page.goto(f.origin + '/agents.html#receiving');
    await f.page.locator('#workspace').waitFor({ state: 'visible' });
    assert.equal(await f.page.locator('#agents-section').isHidden(), true);
    assert.equal(await f.page.locator('#receiving').isHidden(), true);
    assert.equal(await f.page.locator('a[href="#receiving"]:visible').count(), 0);
    assert.equal(await f.page.locator('[data-agent-action="details"]').count(), 0);
    assert.equal(await f.page.locator('#wake-dialog').isHidden(), true);
    assert.equal(await f.page.locator('#skill-instructions').getAttribute('readonly'), '');
    assert.ok(!f.requests.some((r) => /wake|agents\/receiving/.test(r.path)));
    assert.equal(f.mutations.length, 0);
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
    await page.locator('#wake-method').selectOption('webhook');
    assert.equal(await page.locator('#wake-url-label').innerText(), 'Webhook HTTPS URL');
    assert.equal(
      await page.locator('#wake-token-label').innerText(),
      'Signing secret (16+ characters)',
    );
    assert.match(await page.locator('#wake-routine-intro').innerText(), /X-OpenRelay-Signature/);
    await page.locator('#wake-url').fill('https://bot.example.com/hooks/openrelay');
    await page.locator('#wake-token').fill('whsec_fixture_signing_secret_1234');
    await page.locator('#wake-save').click();
    await page.waitForFunction(() =>
      document.querySelector('#wake-result').textContent.startsWith('Connection saved'),
    );
    assert.equal(f.mutations.at(-1).data.provider, 'webhook');
    assert.equal(await page.locator('#wake-token').inputValue(), '');
  },
);
