import assert from 'node:assert/strict';
import { browserTest, waitForAppIdle } from '../../helpers/native-browser.mjs';

async function tasks({ page, base, signIn }) {
  await signIn();
  await page.goto(base + '/#view=tasks');
  await page.locator('.task-row').first().waitFor();
  await waitForAppIdle(page);
}

browserTest('editing another task preserves the standalone new-task draft', async (f) => {
  const { page } = f;
  const existing = (
    await f.api('/tasks', f.owner.access_key, {
      title: 'Existing task B',
      available_to_agents: true,
    })
  ).task;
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
});

browserTest('a rejected save keeps the assignee locked on an accepted task', async (f) => {
  const { page } = f;
  const task = (
    await f.api('/tasks', f.owner.access_key, {
      title: 'Accepted task',
      requested_to: f.muse.principal.id,
    })
  ).task;
  await f.api('/tasks/' + task.id + '/accept', f.muse.token.token, {
    expected_revision: task.revision,
  });
  await tasks(f);
  await page.locator(`[data-task-row="${task.id}"]`).click();
  await page.getByRole('button', { name: 'Edit task', exact: true }).click();
  assert.ok(await page.locator('#task-owner-input').isDisabled());
  await page.locator('#task-description-input').fill('Updated details');
  await page.route('**/api/v1/tasks/' + task.id, (route) =>
    route.request().method() === 'PATCH'
      ? route.fulfill({ status: 400, json: { error: 'Synthetic validation error' } })
      : route.continue(),
  );
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await page.locator('.task-form-error').waitFor({ state: 'visible' });
  assert.ok(
    await page.locator('#task-owner-input').isDisabled(),
    'accepted assignment stays locked',
  );
});

browserTest('task Activity retries after a transient history load failure', async (f) => {
  const { page } = f;
  const task = (
    await f.api('/tasks', f.owner.access_key, {
      title: 'History recovery task',
      available_to_agents: true,
    })
  ).task;
  await tasks(f);
  await page.locator(`[data-task-row="${task.id}"]`).click();
  await page.locator('.task-history summary').waitFor();
  let attempts = 0;
  await page.route('**/api/v1/tasks/' + task.id + '/history?*', (route) => {
    attempts++;
    return attempts === 1
      ? route.fulfill({ status: 503, json: { error: 'Synthetic temporary outage' } })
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
});
