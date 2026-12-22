import { test } from 'node:test';
import { nativeBrowserFixture, waitForAppIdle } from '../helpers/native-browser.mjs';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

test('live burst arrives once per row at two cadences', { timeout: 95000 }, async (t) => {
  const f = await nativeBrowserFixture(t);
  const page = f.page;
  const calls = [];
  page.on('request', (r) => {
    const { pathname } = new URL(r.url());
    if (pathname.startsWith('/api/v1/') && !pathname.endsWith('/events'))
      calls.push(pathname.slice(7));
  });
  await f.start();
  for (const delay of [0, 10, 0, 10]) {
    const rows = await page.locator('#messages [data-message].message').count();
    calls.length = 0;
    const created = [];
    const start = performance.now();
    for (let i = 0; i < 8; i++) {
      if (delay && i) await sleep(delay);
      created.push(
        await f.send(f.muse.token.token, 'Burst ' + (rows + i), { thread_id: f.team.id }),
      );
    }
    const posted = performance.now();
    await page
      .locator('#messages .message[data-message="' + created.at(-1).id + '"]')
      .waitFor({ timeout: 7000 });
    const visible = performance.now();
    await waitForAppIdle(page);
    const ids = await page
      .locator('#messages .message[data-message]')
      .evaluateAll((nodes) => nodes.map((node) => node.dataset.message));
    for (const message of created) assert.equal(ids.filter((id) => id === message.id).length, 1);
    console.log(
      JSON.stringify({
        delay,
        messages: created.length,
        calls: calls.length,
        changeRequests: calls.filter((path) => path === '/browser/changes').length,
        postedMs: Math.round(posted - start),
        visibleMs: Math.round(visible - start),
      }),
    );
  }
});
