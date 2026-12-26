// Run after building with node --test tests/performance/message-collapse.mjs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nativeBrowserFixture, waitForAppIdle } from '../helpers/native-browser.mjs';

const report = (i) =>
  'Review summary ' +
  i +
  '\n' +
  '- **Component:** improved labels. Apply the narrow layout and add a tooltip\n'.repeat(20);

// Keep the native observer and real rendering. Time only callbacks for message text.
function instrument(delay) {
  window.samples = [];
  window.ResizeObserver = class extends ResizeObserver {
    constructor(callback) {
      super((entries, observer) => {
        const start = performance.now();
        callback(entries, observer);
        const ms = performance.now() - start;
        if (entries[0].target.matches('.message-text'))
          window.samples.push({ count: entries.length, ms });
      });
    }
  };
  const fetch = window.fetch;
  window.fetch = async (...args) => {
    const response = await fetch(...args);
    if (window.began && new URL(args[0], location.href).pathname.startsWith('/api/v1/'))
      await new Promise((resolve) => setTimeout(resolve, delay));
    return response;
  };
}

test('Fold 30 reports at a time while paging back through Team', { timeout: 120000 }, async (t) => {
  const { page, start, send, muse } = await nativeBrowserFixture(t);
  for (let i = 1; i <= 300; i++) await send(muse, report(i));
  await page.addInitScript(instrument, 0);
  await start();
  for (let loaded = 30; loaded <= 300; loaded += 30) {
    if (loaded > 30) await page.locator('#more-messages').evaluate((button) => button.click());
    await page.waitForFunction(
      (n) => document.querySelectorAll('#messages .message-expand').length === n,
      loaded,
    );
    // Let the observer see the change in height after folding.
    const samples = await page.evaluate(
      () =>
        new Promise((resolve) => {
          requestAnimationFrame(() =>
            requestAnimationFrame(() => resolve(window.samples.splice(0))),
          );
        }),
    );
    t.diagnostic(JSON.stringify({ loaded, samples }));
  }
});

// Start immediately before restoring connectivity. Allow a frame to render all
// the newly inserted short messages or all the newly folded reports.
function watchRecovery({ rows, long }) {
  const messages = document.querySelector('#messages');
  const watch = new MutationObserver(() => {
    const count = messages.querySelectorAll(
      long ? '[data-collapsed=true]' : '.message-text',
    ).length;
    if (count !== (long ? rows : rows + 1)) return;
    watch.disconnect();
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        window.totalMs = performance.now() - window.began;
      }),
    );
  });
  watch.observe(messages, { subtree: true, childList: true, attributeFilter: ['data-collapsed'] });
  window.samples = [];
  window.began = performance.now();
}

async function reconnect(t, rate, long) {
  const rows = 150,
    delay = 100;
  const { page, browser, send, owner, muse, start } = await nativeBrowserFixture(t);
  await send(owner, 'Ready');
  await page.addInitScript(instrument, delay);
  await start();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.context().setOffline(true);
  await page.waitForFunction(() => !navigator.onLine);
  for (let i = 1; i <= rows; i++) await send(muse, long ? report(i) : 'Update ' + i);
  assert.equal(await page.locator('#messages .message').count(), 1);

  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  await cdp.send('Emulation.setCPUThrottlingRate', { rate });
  const metrics = async () =>
    Object.fromEntries(
      (await cdp.send('Performance.getMetrics')).metrics.map(({ name, value }) => [name, value]),
    );
  const before = await metrics();
  await page.evaluate(watchRecovery, { rows, long });
  await page.context().setOffline(false);
  await page.waitForFunction(() => window.totalMs > 0, null, { timeout: 90000 });
  const after = await metrics();
  const { samples, totalMs } = await page.evaluate(() => ({
    samples: window.samples,
    totalMs: window.totalMs,
  }));
  await waitForAppIdle(page);
  assert.equal(await page.locator('#messages .message').count(), rows + 1);
  assert.equal(await page.locator('#messages .message-expand').count(), long ? rows : 0);
  assert.ok(samples.length > 0);
  t.diagnostic(
    JSON.stringify({
      chromium: browser.version(),
      rows,
      long,
      rate,
      delay,
      layouts: after.LayoutCount - before.LayoutCount,
      layoutMs: (after.LayoutDuration - before.LayoutDuration) * 1000,
      foldMs: samples.reduce((sum, sample) => sum + sample.ms, 0),
      totalMs,
      samples,
    }),
  );
}

for (const rate of [1, 4])
  for (const long of [true, false])
    for (let run = 1; run <= 3; run++)
      test(
        `Recover ${long ? 'reports' : 'short messages'} at ${rate}x CPU slowdown, run ${run}`,
        { timeout: 120000 },
        (t) => reconnect(t, rate, long),
      );
