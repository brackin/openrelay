import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectChannelFixture as fixture } from '../../helpers/chat-browser.mjs';
import {
  nativeBrowserFixture,
  waitForAppIdle,
  dispatchOnline,
  holdRequest,
} from '../../helpers/native-browser.mjs';
import { row, feed, open } from '../../helpers/inbox.mjs';
import { assertNoHorizontalOverflow } from '../../helpers/browser.mjs';

async function refresh(page) {
  await dispatchOnline(page);
  await waitForAppIdle(page);
}

test(
  'Inbox shows saved identities, refreshes changed avatars, and keeps fallbacks honest',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const reset = await page.request.patch(`${f.base}/api/v1/principals/${f.muse.principal.id}`, {
      headers: { Origin: f.base },
      data: { avatar: null },
    });
    assert.equal(reset.status(), 200);
    const saved = await f.send(f.muse, 'A saved identity in the Inbox.', {
      notify: 'all',
    });
    const fallback = await f.send(f.codex, 'An initials identity in the Inbox.', {
      notify: 'all',
    });
    await refresh(page);
    await open(page);
    await row(page, saved).waitFor();
    // An explicit reset to initials wins even when the name matches a preset.
    assert.equal(await row(page, saved).locator('img').count(), 0);
    assert.equal(await row(page, saved).locator('.avatar').textContent(), 'M');
    const preset = await page.request.patch(`${f.base}/api/v1/principals/${f.muse.principal.id}`, {
      headers: { Origin: f.base },
      data: { avatar: 'preset:muse' },
    });
    assert.equal(preset.status(), 200);
    await refresh(page);
    await page.waitForFunction(
      (id) =>
        document.querySelector(`[data-inbox-message="${id}"] img`)?.getAttribute('src') ===
        '/avatars/muse.svg',
      saved.id,
    );
    assert.equal(await row(page, fallback).locator('img').count(), 0);
    // The list can finish refreshing before the directory has the new avatar.
    await waitForAppIdle(page);
    const now = Date.now();
    await page.clock.install({ time: new Date(now) });
    await page.clock.pauseAt(new Date(now + 5000));
    const directory = await holdRequest(page, '**/api/v1/principals');
    try {
      const loaded = page.waitForResponse('**/api/v1/browser/notifications?*');
      await dispatchOnline(page);
      const pending = await directory.requested;
      await loaded;
      await waitForAppIdle(page, pending);
      const response = await page.request.patch(
        `${f.base}/api/v1/principals/${f.muse.principal.id}`,
        { headers: { Origin: f.base }, data: { avatar: 'preset:dots' } },
      );
      assert.equal(response.status(), 200);
    } finally {
      directory.release();
    }
    await waitForAppIdle(page);
    assert.equal(await row(page, saved).locator('img').getAttribute('src'), '/avatars/dots.svg');
    assert.ok(
      (await feed(f)).items.every((item) => item.read_at === null),
      'presentation changes never record reads',
    );
  },
);

test(
  'wide touch screens keep full-sized Inbox controls without expanding visual avatars',
  { timeout: 45000 },
  async (t) => {
    const f = await nativeBrowserFixture(t, {
      pageOptions: { viewport: { width: 1024, height: 900 }, hasTouch: true },
    });
    const { page } = f;
    const message = await f.send(f.muse, 'A notification on a touch device.', {
      to: [f.owner.principal.id],
    });
    await f.signIn();
    await page.goto(f.base + '/#view=inbox');
    await row(page, message).waitFor();
    assert.equal(await page.evaluate(() => matchMedia('(pointer:coarse)').matches), true);
    for (const selector of [
      '[data-inbox-filter="all"]',
      '[data-inbox-filter="unread"]',
      '.inbox-mark',
    ]) {
      const size = await page
        .locator(selector)
        .evaluate((el) => ({ width: el.offsetWidth, height: el.offsetHeight }));
      assert.ok(size.width >= 44 && size.height >= 44, selector + ' has a full touch target');
    }
    assert.equal(
      await row(page, message)
        .locator('.inbox-avatar')
        .evaluate((el) => el.offsetWidth),
      28,
    );
    await assertNoHorizontalOverflow(page);
  },
);
