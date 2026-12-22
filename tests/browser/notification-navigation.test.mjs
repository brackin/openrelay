import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture as fixture } from '../helpers/native-browser.mjs';

test(
  'a late notification-link failure cannot replace the current conversation or sign-in state',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const message = await f.send(
      f.muse.token.token,
      'A message linked from a browser notification',
      { thread_id: f.team.id, notify: 'all' },
    );
    await f.start();
    let release, arrived;
    const held = new Promise((done) => {
      release = done;
    });
    const waiting = new Promise((done) => {
      arrived = done;
    });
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
      await page.locator('#random-link').click();
      await page.waitForFunction(
        () => document.querySelector('#thread-title').textContent === 'Random',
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
      assert.equal(await page.locator('#thread-title').textContent(), 'Random');
    } finally {
      release();
    }
  },
);

test(
  'a current notification-link failure is shown in the app without an unhandled rejection',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const message = await f.send(f.muse.token.token, 'An addressed update', {
      thread_id: f.team.id,
      notify: 'all',
    });
    await f.start();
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
