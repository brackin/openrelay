import assert from 'node:assert/strict';
import {
  routeOnce,
  browserTest,
  holdRequest,
  waitForAppIdle,
} from '../../helpers/native-browser.mjs';

browserTest(
  'a slow DM reopen previews the newest page with its own days and sender runs',
  async ({ page, owner, muse, send, start, app }) => {
    const ids = [];
    const stamp = app.database.prepare('UPDATE messages SET created_at=? WHERE id=?');
    let thread;
    for (let i = 0; i < 38; i++) {
      const message = await send(muse, 'Context for the next update.\nLine two. ' + i, {
        to: [owner.principal.id],
      });
      thread = message.thread_id;
      ids.push(message.id);
      // The newest page begins partway through the middle day's same-minute run.
      const day = i < 4 ? 10 : i < 22 ? 11 : 12;
      stamp.run(`2025-01-${day}T12:00:00.000Z`, message.id);
    }
    await start('thread=' + thread);
    const entries = page.locator('#messages > .topic-entry[data-message]');
    const displayed = () => entries.evaluateAll((rows) => rows.map((row) => row.dataset.message));
    const days = () =>
      page
        .locator('#messages > .message-day-divider')
        .evaluateAll((dividers) => dividers.map((row) => row.nextElementSibling.dataset.message));
    await page.locator('#more-messages').click();
    await entries.nth(37).waitFor();
    assert.deepEqual(await displayed(), ids);
    assert.equal(await entries.nth(8).locator('.is-continuation.is-same-minute').count(), 1);

    // Today's unconfirmed send has its own divider. Neither belongs to the saved page.
    await routeOnce(page, '**/api/v1/messages', (route) => route.abort('failed'));
    await page.locator('#main-message').fill('Keep this attempt');
    await page.locator('#main-message').press('Enter');
    const attempt = page.locator('#messages [data-send-key].is-failed');
    await attempt.waitFor();
    await page.locator('#message-scroll').evaluate((scroll) => (scroll.scrollTop = 0));
    await page.locator('#team-link').click();
    await waitForAppIdle(page);
    const held = await holdRequest(page, (url) => url.pathname === '/api/v1/threads/' + thread);
    try {
      await page.locator(`[data-action="thread"][data-id="${thread}"]`).click();
      await held.requested;
      assert.equal(await page.locator('#messages').evaluate((list) => list.inert), true);
      assert.deepEqual(await displayed(), ids.slice(-30));
      assert.deepEqual(await days(), [ids[8], ids[22]]);
      assert.equal(await entries.first().evaluate((row) => row.matches('.is-continuation')), false);
      assert.equal(await entries.first().locator('.is-continuation, .is-same-minute').count(), 0);
      assert.equal(await entries.nth(1).locator('.is-continuation.is-same-minute').count(), 1);
      assert.equal(
        await page
          .locator(
            '#messages :is([data-send-key], .is-new, .new-message-label, .is-unread-boundary)',
          )
          .count(),
        0,
        'the cached transcript has no send attempt, unread dots or arrival announcements',
      );
      const gap = await page
        .locator('#message-scroll')
        .evaluate((scroll) => scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight);
      assert.ok(Math.abs(gap) <= 1, 'the inert preview opens at the end');
    } finally {
      held.release();
    }
    await attempt.waitFor();
    assert.equal(await page.locator('#messages').evaluate((list) => list.inert), false);
    assert.equal(await page.locator('#main-message').inputValue(), 'Keep this attempt');
    await page.locator('#more-messages').click();
    await entries.nth(37).waitFor();
    assert.deepEqual(await displayed(), ids);
    assert.equal(await entries.nth(8).locator('.is-continuation.is-same-minute').count(), 1);
  },
);

browserTest(
  'a failed reopen clears the preview and Retry restores the live channel and draft',
  async ({ page, owner, send, start }) => {
    const message = await send(owner, 'Team context');
    await start();
    await page.locator('#main-message').fill('Team draft');
    await page.locator('#tasks-link').click();
    await waitForAppIdle(page);
    assert.equal(
      await page.locator('#messages > *').count(),
      0,
      'the hidden chat releases its rows',
    );
    await routeOnce(
      page,
      (url) => url.pathname === '/api/v1/team',
      (route) => route.fulfill({ status: 503, json: { error: { message: 'Try again later' } } }),
    );
    const preview = await page.locator('#team-link').evaluate((link) => {
      link.click();
      const list = document.querySelector('#messages');
      return { inert: list.inert, id: list.querySelector('.topic-entry')?.dataset.message };
    });
    assert.deepEqual(preview, { inert: true, id: message.id });
    await page.locator('#history-status', { hasText: 'Messages couldn’t be loaded' }).waitFor();
    assert.equal(
      await page.locator('#messages > *, #messages[inert], #message-scroll.is-cached').count(),
      0,
    );
    await page.locator('#retry-refresh').click();
    await page.locator(`#messages:not([inert]) > [data-message="${message.id}"]`).waitFor();
    assert.equal(await page.locator('#main-message').inputValue(), 'Team draft');
  },
);
