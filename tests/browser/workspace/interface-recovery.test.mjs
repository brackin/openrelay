import { seedProjectChannel } from '../../helpers/project-channel.mjs';
import assert from 'node:assert/strict';
import {
  browserTest,
  dispatchOnline,
  holdRequest,
  waitForAppIdle,
} from '../../helpers/native-browser.mjs';

// Background refreshes, closed dialogs and keyboard shortcuts must not lose what someone was doing.

/** Follows the page's skip link with the keyboard and returns the focused element's ID. */
async function skip(page) {
  await page.locator('.skip-link').focus();
  await page.keyboard.press('Enter');
  return page.evaluate(() => document.activeElement?.id);
}

browserTest(
  'skip links move focus and leave the page where it is',
  { timeout: 60000 },
  async (f) => {
    seedProjectChannel(f.app.database);
    const { page, base, api, owner } = f;
    const { invite } = await api('/invites', owner.access_key, {});
    await page.goto(`${base}/manage.html#invite=${invite.code}`);
    await page.locator('#auth-form').waitFor();
    assert.equal(await skip(page), 'onboarding');
    assert.equal(await page.locator('#onboarding').getAttribute('data-mode'), 'invite');
    assert.equal(await page.locator('#auth-key').inputValue(), invite.code);

    await f.signIn();
    await page.goto(base + '/agents.html#access');
    await page.locator('#access').waitFor();
    assert.equal(await skip(page), 'main');
    assert.equal(await page.locator('#access').isVisible(), true);

    await page.goto(base + '/#thread=thr_channel_projects');
    await page.locator('#thread-title', { hasText: 'Projects' }).waitFor();
    assert.equal(await skip(page), 'main');
    assert.equal(new URL(page.url()).hash, '#thread=thr_channel_projects');
    assert.equal(await page.locator('#thread-title').textContent(), 'Projects');
  },
);

const taskList = (url) => url.pathname === '/api/v1/tasks';
const firstPage = (url) => taskList(url) && !url.searchParams.has('after');

async function showTasks({ page, base, api, owner, signIn }, count) {
  for (let index = 0; index < count; index++)
    await api('/tasks', owner.access_key, { title: 'Plan ' + index, requested_to: null });
  await signIn();
  await page.goto(base + '/#view=tasks');
  await page.locator('.task-row').first().waitFor();
  await waitForAppIdle(page);
}

browserTest('a full last page shows new tasks without replacing existing rows', async (f) => {
  const { page, owner, api } = f;
  await showTasks(f, 50);
  const rows = page.locator('.task-row');
  const focus = await rows.nth(20).elementHandle();
  await focus.focus();
  const updated = page.waitForResponse((response) => firstPage(new URL(response.url())));
  await api('/tasks', owner.access_key, { title: 'A new task', requested_to: null });
  await updated;
  await waitForAppIdle(page);
  assert.equal(await rows.count(), 51);
  assert.equal(await rows.last().locator('.task-row-title').innerText(), 'A new task');
  assert.equal(await focus.evaluate((row) => document.activeElement === row), true);
  assert.equal(await page.locator('.task-load-more').count(), 0);
});

browserTest('a deadline can pass while the same task row stays focused', async (f) => {
  const { page, owner, api, base } = f;
  const now = Date.now();
  await api('/tasks', owner.access_key, {
    title: 'Review today',
    due_at: new Date(now + 60000).toISOString(),
  });
  await f.signIn();
  await page.clock.setFixedTime(new Date(now));
  await page.goto(base + '/#view=tasks');
  const due = page.locator('.task-row-due');
  await due.waitFor();
  await waitForAppIdle(page);
  assert.doesNotMatch(await due.getAttribute('class'), /is-overdue/);
  const row = await page.locator('.task-row').elementHandle();
  await row.focus();
  await page.clock.setFixedTime(new Date(now + 120000));
  await dispatchOnline(page);
  await page.locator('.task-row-due.is-overdue').waitFor();
  assert.equal(await row.evaluate((node) => document.activeElement === node), true);
});

browserTest(
  'task refreshes during and after Load more preserve the requested page and keyboard focus',
  async (f) => {
    const { page, owner, api } = f;
    await showTasks(f, 53);
    const held = await holdRequest(page, (url) => taskList(url) && url.searchParams.has('after'));
    try {
      await page.locator('.task-load-more').click();
      await held.requested;
      const updated = page.waitForResponse((response) => firstPage(new URL(response.url())));
      await dispatchOnline(page);
      await updated;
    } finally {
      held.release();
    }
    await waitForAppIdle(page);
    const rows = page.locator('[data-task-row]');
    assert.equal(await rows.count(), 53);
    assert.equal(await page.locator('.task-load-more').count(), 0);

    await api('/tasks', owner.access_key, { title: 'Another', requested_to: null });
    await rows.filter({ hasText: 'Another' }).waitFor();
    assert.ok((await rows.count()) >= 53, 'the second page is still shown');

    const row = rows.nth(1),
      id = await row.getAttribute('data-task-row');
    await row.focus();
    await page.keyboard.press('Enter');
    const close = page.getByRole('button', { name: 'Close task' });
    await close.focus();
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.taskRow), id);
  },
);

browserTest('a stale response cannot hide a task created while opening Tasks', async (f) => {
  const { page, owner, api } = f;
  await f.start();
  const hold = await holdRequest(page, firstPage, { afterFetch: true });
  const first = page.waitForRequest((request) => firstPage(new URL(request.url())));
  try {
    await page.locator('#tasks-link').click();
    await hold.requested;
    const changed = page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/v1/browser/changes',
    );
    await api('/tasks', owner.access_key, { title: 'Arrived while loading', requested_to: null });
    await changed;
    await waitForAppIdle(page, await first);
  } finally {
    hold.release();
  }
  await waitForAppIdle(page);
  assert.deepEqual(await page.locator('.task-row-title').allTextContents(), [
    'Arrived while loading',
  ]);
});

browserTest('a change that fails after its dialog closed is still reported', async (f) => {
  const { page, base, muse } = f;
  await f.signIn();
  await page.goto(base + '/agents.html#agent=' + muse.principal.id);
  await page.locator('#agent-advanced summary').click();
  page.on('dialog', (question) => question.accept());
  const { promise: held, resolve: release } = Promise.withResolvers();
  await page.route('**/api/v1/principals/*', async (route) => {
    await held;
    await route.fulfill({ status: 503, json: { error: { message: 'Down for a moment' } } });
  });
  await page.locator('#agent-detail-disable').click();
  await page.keyboard.press('Escape');
  await page.locator('#agent-dialog').waitFor({ state: 'hidden' });
  release();
  await page.locator('#page-error-text', { hasText: 'Down for a moment' }).waitFor();
});

browserTest(
  'message notifications are offered only to a connected agent, and a link says why not',
  async (f) => {
    const { page, base, codex } = f;
    const id = codex.principal.id;
    await f.signIn();
    // Re-enabling a disabled agent restores its identity without restoring its keys.
    for (const active of [false, true]) {
      const response = await page.request.patch(base + '/api/v1/principals/' + id, {
        headers: { Origin: base },
        data: { active },
      });
      assert.equal(response.status(), 200);
    }
    await page.goto(base + '/agents.html#receiving');
    await page.locator(`[data-agent-id="${id}"]`).click();
    const setup = page.locator('#agent-detail-wake');
    assert.equal(await setup.isHidden(), true);
    await page.locator('#agent-detail-close').click();
    await page.locator(`[data-agent-id="${f.muse.principal.id}"]`).click();
    assert.equal(await setup.isVisible(), true);
    await page.goto(base + '/agents.html#wake-agent=' + id);
    await page
      .locator('#page-error-text', { hasText: codex.principal.name + ' isn’t connected yet' })
      .waitFor();
  },
);
