// Run after npm run build:server with node --test tests/performance/chat-send.mjs.
// The fixture owns the credentials, conversation and local SQLite database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture, waitForAppIdle } from '../helpers/native-browser.mjs';

// Start in the browser's capture phase to exclude Playwright's input setup. Keep
// the real network and event stream, recording only the relative request times.
function instrument() {
  const fetch = window.fetch;
  window.fetch = (...args) => {
    const path = new URL(args[0], location.href).pathname;
    if (window.sample && path.startsWith('/api/v1/'))
      window.sample.calls.push([path.slice(7), performance.now() - window.sample.start]);
    return fetch(...args);
  };
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Enter' || event.target.id !== 'main-message') return;
      const start = performance.now(),
        text = event.target.value;
      const sample = (window.sample = { start, calls: [] });
      const list = document.querySelector('#messages');
      const observer = new MutationObserver(() => {
        if (!list.querySelector('.message.is-own-latest')?.textContent.includes(text)) return;
        observer.disconnect();
        requestAnimationFrame(() => {
          sample.frame = performance.now() - start;
        });
      });
      observer.observe(list, { childList: true, subtree: true });
    },
    true,
  );
}

async function measure(page, i) {
  const field = page.locator('#main-message');
  await field.fill('Measured send ' + i);
  const posted = page.waitForResponse('**/api/v1/messages');
  await field.press('Enter');
  const response = await posted;
  assert.equal(response.status(), 201);
  await page.waitForFunction(() => window.sample.frame !== undefined);
  await waitForAppIdle(page);
  return page.evaluate(() => {
    const { calls, frame } = window.sample;
    window.sample = null;
    const post = calls.findIndex(([path]) => path === '/messages');
    return {
      beforePost: calls.slice(0, post).map(([path]) => path),
      postMs: +calls[post][1].toFixed(2),
      confirmedFrameMs: +frame.toFixed(2),
      total: calls.length,
    };
  });
}

for (const rows of [20, 120])
  test('Send from the end of ' + rows + ' loaded Team rows', { timeout: 60000 }, async (t) => {
    const f = await nativeBrowserFixture(t);
    assert.match(f.base, /^http:\/\/127\.0\.0\.1:/);
    for (let i = 1; i <= rows; i++)
      await f.send(f.owner.access_key, 'Preparation item ' + i, { thread_id: f.team.id });
    const { page } = f;
    await page.addInitScript(instrument);
    await f.start();
    const more = page.locator('#more-messages');
    while (await more.isVisible()) {
      await more.click();
      await waitForAppIdle(page);
    }
    assert.equal(await page.locator('#messages .message[data-message]').count(), rows);
    await page.locator('#message-scroll').evaluate((pane) => {
      pane.scrollTop = pane.scrollHeight;
    });
    const samples = [];
    for (let i = 1; i <= 5; i++) samples.push(await measure(page, i));
    t.diagnostic(
      JSON.stringify({ node: process.version, chromium: f.browser.version(), rows, samples }),
    );
  });
