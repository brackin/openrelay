import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture, waitForAppIdle } from '../../helpers/native-browser.mjs';

async function workspace(t) {
  const f = await nativeBrowserFixture(t);
  await f.start();
  return f;
}

test('a saved task link fills in the assignee when the directory arrives after the task', async (t) => {
  const f = await workspace(t);
  const { page } = f;
  const { task } = await f.api('/tasks', f.owner.access_key, {
    title: 'Review the launch checklist',
    requested_to: f.grok.principal.id,
  });
  await page.goto('about:blank');
  const gate = Promise.withResolvers();
  await page.route('**/api/v1/principals', async (route) => {
    await gate.promise;
    await route.continue();
  });
  try {
    await page.goto(f.base + '/#task=' + task.id, { waitUntil: 'domcontentloaded' });
    await page
      .locator('.task-detail h2')
      .filter({ hasText: task.title })
      .waitFor({ timeout: 6000 });
    await page.locator('.task-history > summary').click();
  } finally {
    gate.resolve();
  }
  await waitForAppIdle(page);
  assert.match(await page.locator('.task-facts').innerText(), /Grok Bot/);
  assert.equal(await page.locator('.task-history').evaluate((node) => node.open), true);
  await page.setViewportSize({ width: 320, height: 640 });
  const name = await page
    .locator('.task-facts')
    .getByText('Grok Bot', { exact: true })
    .boundingBox();
  assert.ok(name.height < 40, 'the assignment badge must leave room for the name');
});

test('restoring a draft cannot silently offer an absent assignee’s task to everyone', async (t) => {
  const f = await workspace(t);
  const { page } = f;
  await page.evaluate((id) => {
    sessionStorage.setItem(
      'openrelay.task-edits.v1:' + encodeURIComponent(id),
      JSON.stringify({
        drafts: {
          'new:{}': {
            task_id: null,
            context: {},
            value: {
              title: 'Review this privately',
              requested_to: 'agt_missing',
              available_to_agents: false,
            },
          },
        },
      }),
    );
  }, f.owner.principal.id);
  await page.reload();
  await page.locator('#tasks-link').click();
  await page.getByRole('button', { name: 'New task', exact: true }).click();
  const picker = page.locator('#task-owner-input');
  assert.equal(await picker.inputValue(), 'agt_missing');
  assert.equal(await picker.evaluate((el) => el.checkValidity()), false);
  await picker.selectOption(f.muse.principal.id);
  assert.equal(await picker.evaluate((el) => el.checkValidity()), true);
  assert.equal(await page.locator('#task-title-input').inputValue(), 'Review this privately');
});

test('changing sign-in methods never reuses a different credential', async (t) => {
  const { page, base } = await nativeBrowserFixture(t);
  await page.goto(base + '/manage.html#invite=example');
  const toggle = page.locator('#auth-switch');
  await toggle.waitFor({ timeout: 5000 });
  const key = page.locator('#auth-key');
  assert.equal(await key.inputValue(), 'example');
  await toggle.click();
  assert.equal(await key.inputValue(), '');
  await key.fill('test-only');
  await toggle.click();
  // The invitation came from a link the page has already cleared, so its code is kept.
  assert.equal(await key.inputValue(), 'example');
});

test('editing a rejected chat draft clears stale message length feedback', async (t) => {
  const { page } = await workspace(t);
  const message = page.locator('#main-message');
  await message.fill('😀'.repeat(4100));
  await message.press('Enter');
  const error = page.locator('#main-send-error');
  await error.waitFor({ timeout: 5000 });
  await message.fill('Short enough now');
  assert.equal(await error.isVisible(), false);
});
