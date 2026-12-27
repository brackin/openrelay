import { seedProjectChannel } from '../../helpers/project-channel.mjs';
import assert from 'node:assert/strict';
import { browserTest } from '../../helpers/native-browser.mjs';

browserTest(
  'a late notification-link failure cannot replace the current conversation or sign-in state',
  { timeout: 30000 },
  async ({ app, page, send, muse, start }) => {
    seedProjectChannel(app.database);
    const message = await send(muse, 'A message linked from a browser notification', {
      notify: 'all',
    });
    await start();
    const { promise: held, resolve: release } = Promise.withResolvers();
    const { promise: waiting, resolve: arrived } = Promise.withResolvers();
    await page.route(`**/api/v1/messages/${message.id}`, async (route) => {
      arrived();
      await held;
      await route.fulfill({
        status: 401,
        json: { error: { message: 'A stale notification lookup failed.' } },
      });
    });
    try {
      await page.evaluate((id) => {
        location.hash = new URLSearchParams({ thread: 'thr_team', message: id });
      }, message.id);
      await waiting;
      await page.locator('#custom-channels [data-id="thr_channel_projects"]').click();
      await page.waitForFunction(
        () => document.querySelector('#thread-title').textContent === 'Projects',
      );
      const finished = page.waitForResponse((response) =>
        response.url().endsWith(`/api/v1/messages/${message.id}`),
      );
      release();
      await finished;
      await page.waitForTimeout(250);
      assert.equal(
        await page.locator('#workspace').isVisible(),
        true,
        'stale requests cannot sign out the current view',
      );
      assert.equal(await page.locator('#workspace-error').isHidden(), true);
      assert.equal(await page.locator('#thread-title').textContent(), 'Projects');
    } finally {
      release();
    }
  },
);

browserTest(
  'a current notification-link failure is shown in the app without an unhandled rejection',
  { timeout: 30000 },
  async ({ page, send, muse, start }) => {
    const message = await send(muse, 'An addressed update', {
      notify: 'all',
    });
    await start();
    await page.route(`**/api/v1/messages/${message.id}`, (route) =>
      route.fulfill({
        status: 503,
        json: { error: { message: 'The linked message is temporarily unavailable.' } },
      }),
    );
    await page.evaluate((id) => {
      location.hash = new URLSearchParams({ thread: 'thr_team', message: id });
    }, message.id);
    await page.locator('#workspace-error').waitFor({ state: 'visible' });
    assert.match(
      await page.locator('#workspace-error-text').textContent(),
      /linked message is temporarily unavailable/,
    );
    assert.equal(await page.locator('#workspace').isVisible(), true);
  },
);
