import assert from 'node:assert/strict';
import { browserTest, waitForAppIdle } from '../../helpers/native-browser.mjs';

// A saved retry that lost its idempotency key cannot safely be retried as a fresh operation.
browserTest(
  'a damaged send can be reviewed and edited without silently sending a duplicate',
  async (f) => {
    const { page, owner, team } = f;
    const content = 'Already on the server';
    await f.send(owner, content);
    await f.start();
    await page.evaluate(
      ({ id, thread_id, content }) => {
        sessionStorage.setItem(
          'openrelay-drafts:' + id,
          JSON.stringify([
            [
              'thread:' + thread_id,
              {
                text: content,
                targets: ['all'],
                attempt: { data: { thread_id, type: 'text', content, notify: 'all' } },
              },
            ],
          ]),
        );
      },
      { id: owner.principal.id, thread_id: team.id, content },
    );
    await page.reload();
    await page.locator('#main-message').waitFor({ timeout: 5000 });
    await waitForAppIdle(page);
    await page.press('#main-message', 'Enter');
    await waitForAppIdle(page);
    const count = async () =>
      (await f.api('/export', owner.access_key)).items.filter(
        (message) => message.content === content,
      ).length;
    assert.equal(await count(), 1);
    assert.equal(await page.inputValue('#main-message'), content);
    assert.ok(await page.isDisabled('#main-send'));
    assert.match(await page.textContent('#main-send-error'), /review|check/i);
    await page.fill('#main-message', 'A different follow-up');
    await page.press('#main-message', 'Enter');
    await page
      .locator('#messages')
      .getByText('A different follow-up', { exact: true })
      .waitFor({ timeout: 5000 });
    assert.equal(await count(), 1);
  },
);

browserTest(
  'a damaged retry for a task leaves its draft available for review without creating a second task',
  async (f) => {
    const { page, owner, api } = f;
    const title = 'One saved task';
    await api('/tasks', owner.access_key, { title });
    await f.start();
    await page.evaluate(
      ({ id, title }) => {
        sessionStorage.setItem(
          'openrelay.task-edits.v1:' + id,
          JSON.stringify({
            drafts: {
              'new:{}': {
                task_id: null,
                context: {},
                value: { title, description: 'Keep these notes' },
              },
            },
            pending: { method: 'POST', path: '/tasks', data: { title }, draft_scope: 'new:{}' },
          }),
        );
      },
      { id: owner.principal.id, title },
    );
    const writes = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/v1/tasks')
        writes.push(request.method());
    });
    await page.reload();
    await page.click('#tasks-link');
    await page.locator('.task-draft-notice').first().click({ timeout: 5000 });
    const dialog = page.locator('.task-dialog');
    await dialog.locator('button[type=submit]').click({ timeout: 5000 });
    await waitForAppIdle(page);
    assert.deepEqual(writes, []);
    assert.equal(
      (await api('/tasks', owner.access_key)).items.filter((task) => task.title === title).length,
      1,
    );
    await page.getByRole('button', { name: 'New task', exact: true }).click();
    assert.equal(await page.inputValue('#task-title-input'), title);
    assert.equal(await page.inputValue('#task-description-input'), 'Keep these notes');
  },
);
