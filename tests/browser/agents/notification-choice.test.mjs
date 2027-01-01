import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { test } from 'node:test';
import {
  dispatchOnline,
  nativeBrowserFixture,
  trackRequests,
  waitForAppIdle,
} from '../../helpers/native-browser.mjs';

async function workspace(t, options) {
  const { browser, base, setupSecret, api } = await nativeBrowserFixture(t, { initialize: false });
  const owner = await api('/setup', null, { name: 'Owner', setup_secret: setupSecret });
  // Tabs share cookies and local preferences, but no sessionStorage or opener.
  const context = await browser.newContext(options);
  t.after(() => context.close());
  context.setDefaultTimeout(9500);
  const session = await context.request.post(base + '/api/v1/session', {
    headers: { Origin: base },
    data: { access_key: owner.access_key },
  });
  assert.equal(session.status(), 200);
  const errors = [];
  context.on('weberror', (event) => errors.push(event.error().message));
  t.after(() => assert.deepEqual(errors, []));
  const automatic = new Set();
  await context.route('**/api/v1/agents/receiving*', async (route) => {
    // Keep the real directory and delivery state. Only the receiver is simulated.
    if (!automatic.size) return route.continue();
    const response = await route.fetch({ url: base + '/api/v1/agents/receiving' });
    const json = await response.json();
    for (const agent of json.items) {
      if (automatic.has(agent.id))
        agent.native_wake = {
          supported: true,
          configured: true,
          state: 'accepted',
          pending_count: 0,
        };
    }
    await route.fulfill({ response, json });
  });
  async function open(hash, clock = false) {
    const page = await context.newPage();
    if (clock) await page.clock.install();
    trackRequests(page);
    await page.goto(base + '/agents.html#' + hash);
    await page.locator('#connect-dialog').waitFor();
    await page.evaluate(() =>
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async (text) => {
            window.copied = text;
          },
        },
      }),
    );
    return page;
  }
  return { api, automatic, open, owner };
}

async function invite(page, name, automatic, host = 'codex') {
  await page.click('[data-host="' + host + '"]');
  await page.fill('#agent-name', name);
  assert.match(await page.innerText('#auto-wake-option'), /provider/i);
  await page.setChecked('#agent-auto-wake', automatic);
  await page.click('#create-agent');
  const link = await page.getAttribute('#open-invitation[href]', 'href');
  await waitForAppIdle(page);
  const code = new URLSearchParams(new URL(link, page.url()).hash.slice(1)).get('agent-invite');
  const prompt = await page.inputValue('#invitation-packet');
  assert.ok(prompt.includes(automatic && host === 'codex' ? 'codex --no-post' : '--manual'));
  return code;
}

async function join(api, code) {
  const token = 'agt_' + crypto.randomUUID().replaceAll('-', '');
  const { pairing, principal } = await api('/pairings/request', null, {
    code,
    token_hash: hash('sha256', token),
  });
  assert.equal(pairing.status, 'approved');
  await api('/coordination', token);
  return { token, id: principal.id };
}

async function refresh(page) {
  const updated = page.waitForResponse((response) =>
    response.url().includes('/api/v1/agents/receiving'),
  );
  await dispatchOnline(page);
  await updated;
  await waitForAppIdle(page);
}

async function answerTest(page, api, token) {
  await page.click('#setup-test');
  await page.click('#test-send');
  await page.locator('#test-copy').waitFor();
  const { items } = await api('/inbox', token);
  assert.equal(items.length, 1);
  await api('/messages', token, { type: 'text', content: 'Received.', reply_to: items[0].id });
  await refresh(page);
  await page.locator('#test-open[href*="replyFrom="]').waitFor();
}

async function copyRepair(page, button, fix) {
  assert.deepEqual(await page.locator('#connect-dialog .primary:visible').allTextContents(), [
    'Copy fix for Echo',
  ]);
  await page.evaluate(() => {
    window.copied = '';
  });
  await page.click(button + '.primary');
  assert.ok(await page.evaluate((expected) => window.copied === expected, fix));
}

test('each agent keeps its notification choice after closing setup and replying manually', async (t) => {
  const { api, automatic, open, owner } = await workspace(t, {
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const first = await open('connect-agent');
  const requested = await invite(first, 'Echo', true);
  await first.click('#connect-close');
  await first.click('#add-agent');
  const manual = await invite(first, 'Piper', false);
  await first.close();
  const echo = await join(api, requested);
  const piper = await join(api, manual);

  const page = await open('first-agent');
  assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes('agp_')), false);
  await page.selectOption('#setup-agent', echo.id);
  await page.locator('#setup-repair.primary').waitFor();
  const fix = await page.inputValue('#setup-fix');
  assert.ok(fix.includes('openrelay listen status --profile ' + echo.id));
  for (const secret of [requested, manual, echo.token, owner.access_key, piper.id, 'join --invite'])
    assert.ok(!fix.includes(secret));
  await copyRepair(page, '#setup-repair', fix);
  await answerTest(page, api, echo.token);
  assert.ok(await page.isVisible('#agent-test-panel.needs-attention'));
  await copyRepair(page, '#test-repair', fix);
  assert.equal(await page.innerText('#test-open'), 'Open chat with Echo');
  assert.equal(await page.isVisible('#test-open.primary'), false);

  // A real reply proves the DM round trip. Only an observed receiver clears the warning.
  automatic.add(echo.id);
  await refresh(page);
  await page.locator('#test-open.primary').waitFor();
  assert.equal(await page.isVisible('#agent-test-panel.needs-attention'), false);
  assert.equal(await page.isVisible('#test-repair'), false);
  await page.close();

  const next = await open('first-agent');
  await next.setViewportSize({ width: 1280, height: 800 });
  await next.selectOption('#setup-agent', echo.id);
  assert.match(await next.innerText('#setup-mode'), /Notified automatically/);
  assert.equal(await next.isVisible('#setup-repair'), false);
  await next.selectOption('#setup-agent', piper.id);
  assert.match(await next.innerText('#setup-mode'), /Checks when asked/);
  assert.equal(await next.isVisible('#setup-repair'), false);
  await answerTest(next, api, piper.token);
  assert.equal(await next.isVisible('#agent-test-panel.needs-attention'), false);
  assert.equal(await next.isVisible('#test-repair'), false);
  assert.equal(await next.innerText('#test-open.primary'), 'Open chat with Piper');
});

test('a Muse timer stays unverified after a reply unless a receiver connects', async (t) => {
  const { api, automatic, open } = await workspace(t);
  const page = await open('connect-agent');
  const agent = await join(api, await invite(page, 'Desk', true, 'muse'));
  await refresh(page);
  await page.locator('#setup-test').waitFor();
  assert.match(await page.innerText('#setup-mode'), /can’t verify.*Muse/);
  assert.equal(await page.isVisible('#setup-repair'), false);
  await answerTest(page, api, agent.token);
  assert.match(await page.innerText('#test-status'), /can’t verify.*Muse/);
  assert.equal(await page.isVisible('#test-repair'), false);
  assert.equal(await page.isVisible('#agent-test-panel.needs-attention'), false);
  automatic.add(agent.id);
  await refresh(page);
  assert.match(await page.innerText('#test-status'), /Notified automatically/);
});

test('declining automatic checks keeps the copied MCP instructions manual', async (t) => {
  const { api, automatic, open, owner } = await workspace(t, {
    viewport: { width: 1280, height: 800 },
  });
  const page = await open('connect-agent');
  await page.click('[data-host="mcp"]');
  assert.equal(await page.isVisible('#remote-auto-wake'), false);
  const { principal } = await api('/agents', owner.access_key, { name: 'Echo' });
  await refresh(page);
  await page.locator('#remote-auto-wake').waitFor();
  assert.ok(await page.isVisible('#copy-setup'));
  assert.match(await page.inputValue('#setup-instructions'), /inbox\.ready/);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.uncheck('#remote-auto-wake');
  await refresh(page);
  assert.equal(await page.isChecked('#remote-auto-wake'), false);
  await page.click('#copy-setup');
  const prompt = await page.evaluate(() => window.copied);
  assert.match(prompt, /get_context/);
  assert.ok(prompt.includes(principal.id));
  assert.doesNotMatch(prompt, /subscribe|inbox\.ready/i);
  assert.equal(await page.isVisible('#setup-repair'), false);
  automatic.add(principal.id);
  await refresh(page);
  await page.locator('#remote-auto-wake').waitFor({ state: 'hidden' });
  assert.match(await page.innerText('#setup-mode'), /Notified automatically/);
});

test('fresh connections get a minute to start before repair, including clipboard fallback', async (t) => {
  const { api, open } = await workspace(t, { viewport: { width: 360, height: 780 } });
  const page = await open('connect-agent', true);
  const code = await invite(page, 'Echo', true);
  const { id } = await join(api, code);
  await refresh(page);
  await page.locator('#setup-test.primary').waitFor();
  assert.match(await page.innerText('#setup-mode'), /Waiting for automatic notifications/);
  assert.equal(await page.isVisible('#setup-repair'), false);
  await page.clock.fastForward(61000);
  await page.locator('#setup-repair.primary').waitFor();
  await page.evaluate(() => {
    navigator.clipboard.writeText = () => Promise.reject(new Error('clipboard disabled'));
  });
  await page.click('#setup-repair');
  await page.locator('#setup-fix:focus').waitFor();
  assert.ok((await page.inputValue('#setup-fix')).includes('--profile ' + id));
  assert.equal(
    await page.locator('#setup-fix').evaluate((area) => area.selectionEnd === area.value.length),
    true,
  );
});
