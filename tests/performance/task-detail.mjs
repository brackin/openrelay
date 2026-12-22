// Run with node --test tests/performance/task-detail.mjs after building the server.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nativeBrowserFixture, waitForAppIdle } from '../helpers/native-browser.mjs';

test('switch between tasks with an open list', { timeout: 45000 }, async (t) => {
  const f = await nativeBrowserFixture(t);
  const { page } = f;
  const tasks = [];
  for (let i = 0; i < 30; i++) {
    const { task } = await f.api('/tasks', f.owner.access_key, {
      title: 'Compare option ' + i,
      available_to_agents: true,
    });
    tasks.push(task);
  }
  await f.start();
  await page.locator('#tasks-link').click();
  await page.locator('.task-row').first().waitFor();
  await waitForAppIdle(page);
  assert.equal(await page.locator('.task-row').count(), tasks.length);
  const calls = [];
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/api/v1/tasks')) calls.push(pathname);
  });
  await page.evaluate(() => {
    window.rowsAdded = 0;
    new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes) {
          if (node.nodeType === 1)
            window.rowsAdded +=
              Number(node.matches('.task-row')) + node.querySelectorAll('.task-row').length;
        }
    }).observe(document.querySelector('#tasks-panel'), { subtree: true, childList: true });
  });
  const timings = [];
  for (const task of tasks.slice(-5).reverse()) {
    const row = page.locator('[data-task-row="' + task.id + '"]');
    timings.push(
      await row.evaluate((button) => {
        const start = performance.now();
        button.click();
        return performance.now() - start;
      }),
    );
    await page.locator('.task-detail h2').filter({ hasText: task.title }).waitFor();
    await waitForAppIdle(page);
    assert.equal(await row.getAttribute('aria-current'), 'true');
  }
  t.diagnostic(
    JSON.stringify({
      rowsAdded: await page.evaluate(() => window.rowsAdded),
      listRequests: calls.filter((path) => path === '/api/v1/tasks').length,
      requests: calls.length,
      clickMs: timings,
    }),
  );
});
