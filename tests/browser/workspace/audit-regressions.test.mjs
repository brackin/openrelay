// Regression tests converted from the audit reproductions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture as fixture, waitForAppIdle } from '../../helpers/native-browser.mjs';

async function tasks(f) {
  await f.page.locator('#tasks-link').click();
  await waitForAppIdle(f.page);
}

test(
  'editing another task preserves the standalone new-task draft',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const existing = (
      await f.api('/tasks', f.owner.access_key, {
        title: 'Existing task B',
        available_to_agents: true,
      })
    ).task;
    await f.start();
    await tasks(f);
    await page.getByRole('button', { name: 'New task', exact: true }).click();
    await page.locator('#task-title-input').fill('Unsent task A with important work');
    await page.keyboard.press('Escape');
    await page.locator(`[data-task-row="${existing.id}"]`).click();
    await page.getByRole('button', { name: 'Edit task', exact: true }).click();
    await page.locator('#task-description-input').fill('An unrelated edit to B');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'New task', exact: true }).click();
    assert.equal(
      await page.locator('#task-title-input').inputValue(),
      'Unsent task A with important work',
    );
  },
);

test(
  'a rejected save keeps the assignee locked on an accepted task',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const task = (
      await f.api('/tasks', f.owner.access_key, {
        title: 'Accepted task',
        requested_to: f.muse.principal.id,
      })
    ).task;
    const accepted = await fetch(f.base + '/api/v1/tasks/' + task.id + '/accept', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + f.muse.token.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        expected_revision: task.revision,
        idempotency_key: crypto.randomUUID(),
      }),
    });
    assert.equal(accepted.status, 200, await accepted.clone().text());
    await f.start();
    await tasks(f);
    await page.locator(`[data-task-row="${task.id}"]`).click();
    await page.getByRole('button', { name: 'Edit task', exact: true }).click();
    assert.ok(await page.locator('#task-owner-input').isDisabled());
    await page.locator('#task-description-input').fill('Updated details');
    await page.route('**/api/v1/tasks/' + task.id, (route) =>
      route.request().method() === 'PATCH'
        ? route.fulfill({
            status: 400,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Synthetic validation error' }),
          })
        : route.continue(),
    );
    await page.getByRole('button', { name: 'Save changes', exact: true }).click();
    await page.locator('.task-form-error').waitFor({ state: 'visible' });
    assert.ok(
      await page.locator('#task-owner-input').isDisabled(),
      'accepted assignment stays locked',
    );
  },
);

test(
  'task Activity retries after a transient history load failure',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const task = (
      await f.api('/tasks', f.owner.access_key, {
        title: 'History recovery task',
        available_to_agents: true,
      })
    ).task;
    await f.start();
    await tasks(f);
    await page.locator(`[data-task-row="${task.id}"]`).click();
    await page.locator('.task-history summary').waitFor();
    let attempts = 0;
    await page.route('**/api/v1/tasks/' + task.id + '/history?*', (route) => {
      attempts++;
      return attempts === 1
        ? route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Synthetic temporary outage' }),
          })
        : route.continue();
    });
    await page.locator('.task-history > summary').click();
    await page.locator('.task-history-items > p').waitFor();
    await page.locator('.task-history > summary').click();
    await page.locator('.task-history > summary').click();
    await page.waitForFunction(() => document.querySelector('.task-history-record') !== null);
    await waitForAppIdle(page);
    assert.equal(attempts, 2, 'reopening retries the failed request');
    assert.ok((await page.locator('.task-history-record').count()) > 0);
  },
);
