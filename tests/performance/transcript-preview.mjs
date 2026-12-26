// Run after building each checkout. Reopen the same DM after reading different amounts of history.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { holdRequest, nativeBrowserFixture, waitForAppIdle } from '../helpers/native-browser.mjs';

async function threadTime(cdp) {
  const { metrics } = await cdp.send('Performance.getMetrics');
  return metrics.find((metric) => metric.name === 'ThreadTime').value;
}

async function measure(page, cdp, selector) {
  await cdp.send('HeapProfiler.collectGarbage');
  await cdp.send('HeapProfiler.collectGarbage');
  const { nodes, jsEventListeners } = await cdp.send('Memory.getDOMCounters');
  const { usedSize, embedderHeapUsedSize } = await cdp.send('Runtime.getHeapUsage');
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  try {
    const before = await threadTime(cdp);
    const blockedMs = await page.evaluate((selector) => {
      const button = document.querySelector(selector);
      const start = performance.now();
      button.click();
      return performance.now() - start;
    }, selector);
    const cpuMs = ((await threadTime(cdp)) - before) * 1000;
    return {
      nodes,
      jsEventListeners,
      usedSize,
      embedderHeapUsedSize,
      blockedMs: +blockedMs.toFixed(1),
      cpuMs: +cpuMs.toFixed(1),
    };
  } finally {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  }
}

for (const rows of [30, 300, 900]) {
  test(`reopen a DM after loading ${rows} messages`, { timeout: 180000 }, async (t) => {
    const { page, owner, muse, send, start, browser } = await nativeBrowserFixture(t);
    const home = await send(owner, 'Home');
    let last;
    for (let i = 1; i <= rows; i++)
      last = await send(
        owner,
        'Recent note ' + i + ' with action items and a second line of context.',
        {
          to: [muse.principal.id],
        },
      );
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable', { timeDomain: 'threadTicks' });
    await start();
    await page.keyboard.press('Tab');
    const selector = `[data-action="thread"][data-id="${last.thread_id}"]`;
    const messages = page.locator('#messages > .topic-entry[data-message]');
    await page.locator(selector).click();
    await page.locator(`#messages [data-message="${last.id}"]`).first().waitFor();
    const more = page.locator('#more-messages');
    while (await more.isVisible()) {
      const count = await messages.count();
      await more.evaluate((button) => button.click());
      await messages.nth(count).waitFor();
    }
    await waitForAppIdle(page);
    assert.equal(await messages.count(), rows);
    await page.locator('#team-link').click();
    await page.locator(`#messages:not([inert]) > [data-message="${home.id}"]`).waitFor();
    await waitForAppIdle(page);
    assert.equal(await messages.count(), 1);

    // Keep the network response and the live transcript out of the preview measurements.
    const held = await holdRequest(
      page,
      (url) => url.pathname === '/api/v1/threads/' + last.thread_id,
    );
    try {
      const stats = await measure(page, cdp, selector);
      await held.requested;
      const previewRows = await messages.count();
      assert.equal(await page.locator('#messages').evaluate((list) => list.inert), true);
      assert.equal(await messages.last().getAttribute('data-message'), last.id);
      t.diagnostic(JSON.stringify({ chromium: browser.version(), rows, previewRows, ...stats }));
    } finally {
      held.release();
    }
    await page.locator(`#messages:not([inert]) > [data-message="${last.id}"]`).waitFor();
    assert.equal(await messages.count(), 30);
  });
}
