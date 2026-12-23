import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture, waitForAppIdle } from '../../helpers/native-browser.mjs';

test(
  'a healthy native stream delivers messages, receipts and reactions without periodic refresh',
  { timeout: 30000 },
  async (t) => {
    const f = await nativeBrowserFixture(t),
      { page } = f;
    await page.addInitScript(() => {
      const Source = window.EventSource;
      window.liveFrames = [];
      window.EventSource = class extends Source {
        constructor(...args) {
          super(...args);
          for (const event of ['ready', 'change'])
            this.addEventListener(event, () => window.liveFrames.push(event));
        }
      };
    });
    const own = await f.send(f.owner.access_key, 'An update waiting for an agent to read', {
      thread_id: f.team.id,
    });
    let probes = 0;
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/v1/browser/changes') probes++;
    });
    await f.start();
    await page.waitForFunction(() => window.liveFrames.includes('ready'));
    await waitForAppIdle(page);
    const baseline = probes;
    await page.waitForTimeout(2500);
    assert.equal(probes, baseline, 'healthy chat does not keep the old two-second polling loop');
    const message = await f.send(
      f.muse.token.token,
      'A live update delivered over the open connection',
      { thread_id: f.team.id },
    );
    await page
      .locator(`#messages .message[data-message="${message.id}"]`)
      .waitFor({ timeout: 1800 });
    await waitForAppIdle(page);
    await f.api('/messages/' + own.id, f.muse.token.token);
    await page.waitForFunction(
      (id) => document.querySelector(`[data-receipt-message="${id}"]`)?.textContent.includes('1'),
      own.id,
      { timeout: 1800 },
    );
    const response = await fetch(f.base + '/api/v1/messages/' + own.id + '/reactions', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + f.grok.token.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ emoji: '👍' }),
    });
    assert.equal(response.status, 200);
    await page
      .locator(`#messages [data-message="${own.id}"] [data-reaction-emoji="👍"]`)
      .waitFor({ timeout: 1800 });
    assert.ok(
      await page.evaluate(
        () => window.liveFrames.filter((event) => event === 'change').length >= 3,
      ),
    );
  },
);

test(
  'chat falls back to bounded refresh when the event endpoint is unavailable',
  { timeout: 30000 },
  async (t) => {
    const f = await nativeBrowserFixture(t),
      { page } = f;
    await page.route('**/api/v1/browser/events?*', (route) =>
      route.fulfill({ status: 503, json: { error: { message: 'Stream unavailable' } } }),
    );
    await f.start();
    const message = await f.send(f.muse.token.token, 'A message delivered by the fallback', {
      thread_id: f.team.id,
    });
    await page
      .locator(`#messages .message[data-message="${message.id}"]`)
      .waitFor({ timeout: 6000 });
    assert.equal(await page.locator('#workspace-error').isHidden(), true);
  },
);
