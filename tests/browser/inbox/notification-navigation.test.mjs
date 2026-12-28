import { seedProjectChannel } from '../../helpers/project-channel.mjs';
import assert from 'node:assert/strict';
import { browserTest, routeOnce, waitForAppIdle } from '../../helpers/native-browser.mjs';

browserTest(
  'notification links ignore stale failures but report errors on the active lookup',
  { timeout: 30000 },
  async ({ app, page, send, muse, start }) => {
    seedProjectChannel(app.database);
    const message = await send(muse, 'A message linked from a browser notification', {
      notify: 'all',
    });
    await start();
    const { promise: held, resolve: release } = Promise.withResolvers();
    const { promise: waiting, resolve: arrived } = Promise.withResolvers();
    const lookup = `**/api/v1/messages/${message.id}`;
    const openLink = () =>
      page.evaluate((id) => {
        location.hash = new URLSearchParams({ thread: 'thr_team', message: id });
      }, message.id);
    await routeOnce(page, lookup, async (route) => {
      arrived();
      await held;
      await route.fulfill({
        status: 401,
        json: { error: { message: 'A stale notification lookup failed.' } },
      });
    });
    try {
      await openLink();
      await waiting;
      await page.locator('#custom-channels [data-id="thr_channel_projects"]').click();
      await page.waitForFunction(
        () => document.querySelector('#thread-title').textContent === 'Projects',
      );
      const finished = page.waitForResponse(lookup);
      release();
      await finished;
      await waitForAppIdle(page);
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

    // Following the same link again should surface a failure in the current view.
    await routeOnce(page, lookup, (route) =>
      route.fulfill({
        status: 503,
        json: { error: { message: 'The linked message is temporarily unavailable.' } },
      }),
    );
    await openLink();
    await page.locator('#workspace-error').waitFor({ state: 'visible' });
    assert.match(
      await page.locator('#workspace-error-text').textContent(),
      /linked message is temporarily unavailable/,
    );
    assert.equal(await page.locator('#workspace').isVisible(), true);
  },
);
