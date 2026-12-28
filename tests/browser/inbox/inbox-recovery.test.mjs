import { seedProjectChannel } from '../../helpers/project-channel.mjs';
import assert from 'node:assert/strict';
import {
  browserTest,
  dispatchOnline,
  holdRequest,
  routeOnce,
  waitForAppIdle,
} from '../../helpers/native-browser.mjs';
import { feed, open, refresh, row } from '../../helpers/inbox.mjs';

const pages = '**/api/v1/browser/notifications?*';
const read = '**/api/v1/browser/notifications/read';
const note = (f, title) => f.send(f.muse, title, { to: [f.owner.principal.id] });

browserTest('retrying a lost Mark all read response never includes newer mail', async (f) => {
  const { page } = f;
  const first = await note(f, 'Original mail');
  await f.start();
  await open(page);
  const attempts = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.endsWith('/notifications/read'))
      attempts.push(request.postDataJSON().through_seq);
  });
  await routeOnce(page, read, async (route) => {
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    await route.abort('connectionclosed');
  });
  await page.locator('.inbox-mark').click();
  const retry = page.locator('.inbox-retry');
  await retry.waitFor();
  assert.equal((await feed(f)).unread_count, 0);
  const later = await note(f, 'After the click');
  await row(page, later).waitFor();
  await page.locator('[data-inbox-filter=all]').click();
  await row(page, later).waitFor();
  await waitForAppIdle(page);
  assert.ok(await retry.isVisible(), 'the failed read belongs to the identity, not the filter');
  await retry.click();
  await waitForAppIdle(page);
  const saved = await feed(f);
  assert.deepEqual(attempts, [String(first.seq), String(first.seq)]);
  assert.equal(saved.unread_count, 1);
  assert.equal(saved.items[0].id, later.id);
  assert.equal(saved.items[0].read_at, null);
});

browserTest(
  'refreshing only the badge leaves the displayed Inbox and its read cutoff intact',
  async (f) => {
    seedProjectChannel(f.app.database);
    const { page } = f;
    const first = await note(f, 'Visible to the reader');
    await f.start();
    await open(page);
    await row(page, first).waitFor();
    await page.locator('#custom-channels [data-id="thr_channel_projects"]').click();
    await waitForAppIdle(page);
    await page.evaluate(() => {
      window.updates = 0;
      new MutationObserver((records) => {
        window.updates += records.length;
      }).observe(document.querySelector('.inbox-list'), { childList: true, subtree: true });
    });
    const later = await note(f, 'While in another channel');
    await refresh(page, 2);
    await waitForAppIdle(page);
    const mutations = await page.evaluate(() => window.updates);
    const pending = await holdRequest(page, pages);
    try {
      await page.locator('#inbox-link').click();
      const held = await pending.requested;
      assert.equal(await row(page, later).count(), 0);
      const mark = page.waitForRequest(read);
      await page.locator('.inbox-mark').click();
      const cutoff = (await mark).postDataJSON().through_seq;
      await waitForAppIdle(page, held);
      assert.equal(cutoff, String(first.seq));
      assert.equal((await feed(f)).unread_count, 1);
      assert.equal(mutations, 0, 'hidden rows are untouched');
    } finally {
      pending.release();
    }
    await row(page, later).waitFor();
  },
);

browserTest(
  'a broken earlier page can be retried without losing earlier mail or the current selection',
  async (f) => {
    const { page } = f;
    const first = await note(f, 'A question higher in the history');
    for (let n = 0; n < 20; n++) await note(f, 'Subsequent note ' + n);
    await f.start();
    await open(page);
    await waitForAppIdle(page);
    const selected = page.locator('.inbox-item').nth(7);
    await selected.focus();
    await selected.evaluate((item) => {
      window.senderText = item.querySelector('strong').firstChild;
    });
    const response = page.waitForResponse(pages);
    await dispatchOnline(page);
    await response;
    await waitForAppIdle(page);
    const retained = await selected.evaluate(
      (item) =>
        item === document.activeElement &&
        item.querySelector('strong').firstChild === window.senderText,
    );
    await routeOnce(page, '**/api/v1/browser/notifications?*before=*', (route) =>
      route.fulfill({ status: 503, json: { error: { message: 'Offline' } } }),
    );
    await page.locator('.inbox-more').click();
    await page.locator('.inbox-retry').waitFor();
    assert.equal(await page.locator('.inbox-item').count(), 20);
    const resumed = page.waitForRequest(pages);
    await page.locator('.inbox-retry').click();
    assert.ok(
      new URL((await resumed).url()).searchParams.get('before'),
      'retry requests the same continuation',
    );
    await row(page, first).waitFor();
    assert.equal(await page.locator('.inbox-item').count(), 21);
    assert.ok(retained, 'an unchanged refresh preserves focus and text nodes');
  },
);

browserTest(
  'incomplete Inbox pages and read responses leave the last confirmed state visible',
  async (f) => {
    const { page } = f;
    const first = await note(f, 'Do not erase this notification');
    await f.start();
    await open(page);
    await row(page, first).waitFor();
    await waitForAppIdle(page);
    await page.route(pages, (route) =>
      route.fulfill({ json: { items: [], has_more: false, next_cursor: '0' } }),
    );
    const result = page.waitForResponse(pages);
    await dispatchOnline(page);
    await result;
    await waitForAppIdle(page);
    assert.equal(await row(page, first).count(), 1);
    assert.equal(await page.locator('#inbox-link').getAttribute('aria-label'), 'Inbox, 1 unread');
    assert.match(await page.locator('.inbox-status').innerText(), /refresh/);
    await page.unroute(pages);
    await routeOnce(page, read, (route) => route.fulfill({ json: {} }));
    await page.locator('.inbox-mark').click();
    await waitForAppIdle(page);
    assert.match(await page.locator('.inbox-status').innerText(), /mark messages read/);
    assert.equal((await feed(f)).unread_count, 1);
    await page.locator('.inbox-retry').click();
    await page.locator('.inbox-empty').waitFor();
    assert.equal((await feed(f)).unread_count, 0);
  },
);
