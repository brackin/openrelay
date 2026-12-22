// Run with Node 24 against the current checkout. Only own fixture data is used.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nativeBrowserFixture, waitForAppIdle } from '../helpers/native-browser.mjs';
import { buildTestAssets } from '../helpers/frontend.mjs';

function profile({ id, thread, delay }) {
  const original = window.fetch;
  const stats = (window.openStats = { metadata: 0, page: 0, lookup: 0 });
  window.fetch = async (...args) => {
    const url = new URL(args[0], location.href);
    if (!url.pathname.startsWith('/api/v1/')) return original(...args);
    if (url.pathname === '/api/v1/threads/' + thread)
      stats[url.searchParams.has('metadata_only') ? 'metadata' : 'page']++;
    if (url.pathname === '/api/v1/messages/' + id) stats.lookup++;
    const result = await original(...args);
    await new Promise((done) => setTimeout(done, delay));
    return result;
  };
  const observer = new MutationObserver(() => {
    const row = document.querySelector('#messages .message[data-message="' + id + '"]');
    if (!row) return;
    if (!stats.first)
      requestAnimationFrame(() => {
        stats.first ??= Math.round(performance.now());
      });
    if (!row.classList.contains('is-targeted')) return;
    observer.disconnect();
    requestAnimationFrame(() => {
      stats.target = Math.round(performance.now());
    });
  });
  observer.observe(document, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class'],
  });
}

test('open a signed-in direct message link', { timeout: 90000 }, async (t) => {
  const f = await nativeBrowserFixture(t, { assetsDirectory: await buildTestAssets(t) });
  const { page } = f;
  let message;
  for (let i = 1; i <= 20; i++)
    message = await f.send(f.owner.access_key, 'Preparation item ' + i, {
      to: [f.muse.principal.id],
    });
  await f.start();
  const { id, thread_id: thread } = message;
  const delay = 100;
  await page.addInitScript(profile, { id, thread, delay });
  const samples = [];
  for (let i = 0; i < 6; i++) {
    // Start a new document and keep the session cookie.
    await page.goto('about:blank');
    await page.goto(f.base + '/#thread=' + thread + '&message=' + id);
    await page.waitForFunction(() => window.openStats.target);
    await waitForAppIdle(page);
    assert.equal(await page.locator('#messages .message').count(), 20);
    const sample = await page.evaluate(() => window.openStats);
    assert.ok(sample.page >= 1);
    if (i > 0) samples.push(sample);
  }
  t.diagnostic(JSON.stringify({ chromium: f.browser.version(), delay, samples }));
  for (const metric of ['first', 'target', 'metadata', 'page', 'lookup'])
    t.diagnostic(metric + ' median ' + samples.map((s) => s[metric]).sort((a, b) => a - b)[2]);
});
