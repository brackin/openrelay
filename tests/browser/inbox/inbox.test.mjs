import { row, open, feed, refresh, untilFeed, holdMarkRead } from '../../helpers/inbox.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectChannelFixture as fixture, unread } from '../../helpers/chat-browser.mjs';
import {
  holdRequest,
  routeOnce,
  signOut,
  waitForAppIdle,
  dispatchOnline,
} from '../../helpers/native-browser.mjs';
import { assertNoHorizontalOverflow } from '../../helpers/browser.mjs';

const unreadPage = (url) =>
  url.pathname === '/api/v1/browser/notifications' &&
  url.searchParams.get('unread_only') === 'true';

test(
  'Inbox shares addressed notifications, keeps previews unread and opens exact replies and DMs without losing drafts',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const root = await f.send(f.muse, 'A shared update', {
      notify: 'all',
    });
    const dm = await f.send(f.muse, 'A direct question', { to: [f.owner.principal.id] });
    const reply = await f.send(f.grok, 'The exact reply to open', {
      reply_to: root.id,
      notify: 'all',
    });
    await f.send(f.muse, 'For another agent', { mentions: [f.grok.principal.id] });
    await f.send(f.muse, 'Agent discussion', { to: [f.grok.principal.id] });
    await f.send(f.owner, 'My own update', { notify: 'all' });
    await page.locator('#main-message').fill('Keep this Projects draft');
    await refresh(page, 3);
    await open(page);
    await row(page, reply).waitFor();
    const ids = [reply.id, dm.id, root.id];
    assert.deepEqual(
      await page
        .locator('.inbox-item')
        .evaluateAll((items) => items.map((item) => item.dataset.inboxMessage)),
      ids,
    );
    assert.match(await row(page, reply).innerText(), /Team · Reply/);
    assert.match(page.url(), /#view=inbox$/);
    await waitForAppIdle(page);
    const previews = await feed(f);
    assert.equal(previews.unread_count, 3);
    assert.deepEqual(
      previews.items.map((item) => [item.id, item.read_at]),
      ids.map((id) => [id, null]),
    );
    // Embedded hosts can display the conversation without giving the document focus.
    await page.addInitScript(() =>
      Object.defineProperty(document, 'hasFocus', { value: () => false, configurable: true }),
    );
    await page.reload();
    await page.locator('#inbox-panel').waitFor({ state: 'visible' });
    await row(page, reply).click();
    await page.locator(`#topic-messages .message[data-message="${reply.id}"]`).waitFor();
    assert.equal(await page.locator('#topic-root .message').getAttribute('data-message'), root.id);
    assert.equal(await page.locator('#inbox-panel').isHidden(), true);
    await untilFeed(f, (data) => data.items.find((item) => item.id === reply.id)?.read_at);
    const receipts = await f.status(reply);
    assert.equal(receipts.readers.length, 0, 'previewing and opening are not agent reads');
    assert.ok(receipts.recipients.every((item) => item.acked_at === null));
    await page.locator('#custom-channels [data-id="thr_channel_projects"]').click();
    await page.waitForFunction(
      () => document.querySelector('#thread-title').textContent === 'Projects',
    );
    assert.equal(await page.locator('#main-message').inputValue(), 'Keep this Projects draft');
    await open(page);
    assert.equal((await feed(f)).items.find((item) => item.id === dm.id).read_at, null);
    await row(page, dm).click();
    await page.locator(`#messages .message[data-message="${dm.id}"]`).waitFor();
    assert.equal(await page.locator('#topic-panel').isHidden(), true);
    await untilFeed(f, (data) => data.items.find((item) => item.id === dm.id)?.read_at);
  },
);

test(
  'Unread uses server pagination beyond the latest 100 read messages and All reports its bounded window honestly',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const oldest = await f.send(f.muse, 'An older unread question', {
      to: [f.owner.principal.id],
    });
    const recent = [];
    for (let index = 0; index < 105; index++)
      recent.push(
        await f.send(f.grok, `Already read update ${index}`, {
          to: [f.owner.principal.id],
        }),
      );
    for (let offset = 0; offset < recent.length; offset += 100) {
      const response = await page.request.post(f.base + '/api/v1/browser/read', {
        headers: { Origin: f.base },
        data: { message_ids: recent.slice(offset, offset + 100).map((item) => item.id) },
      });
      assert.equal(response.status(), 200);
    }
    const paths = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.pathname === '/api/v1/browser/notifications') paths.push(url);
    });
    await refresh(page, 1);
    await open(page);
    await row(page, oldest).waitFor();
    assert.equal(await page.locator('.inbox-item').count(), 1);
    assert.ok(paths.some((url) => url.searchParams.get('unread_only') === 'true'));
    await page.locator('[data-inbox-filter="all"]').click();
    await page.waitForFunction(() => document.querySelectorAll('.inbox-item').length === 20);
    for (const count of [40, 60, 80, 100]) {
      await page.locator('.inbox-more').click();
      await page.waitForFunction(
        (value) => document.querySelectorAll('.inbox-item').length === value,
        count,
      );
    }
    assert.equal(await row(page, oldest).count(), 0);
    assert.match(await page.locator('.inbox-limit').innerText(), /latest 100 messages/);
    assert.equal(await page.locator('.inbox-more').isHidden(), true);
    await page.locator('[data-inbox-filter="unread"]').click();
    await row(page, oldest).waitFor();
    assert.equal((await feed(f)).unread_count, 1);
  },
);

test(
  'Inbox updates live and Mark all read preserves arrivals after the displayed snapshot',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const first = await f.send(f.muse, 'Addressed before clearing', {
      to: [f.owner.principal.id],
    });
    await refresh(page, 1);
    await open(page);
    await row(page, first).waitFor();
    await routeOnce(page, '**/api/v1/browser/notifications/read', (route) =>
      route.fulfill({
        status: 503,
        json: { error: { message: 'The read update is unavailable.' } },
      }),
    );
    await page.locator('.inbox-mark').click();
    await page.locator('.inbox-retry').waitFor({ state: 'visible' });
    assert.equal((await feed(f)).unread_count, 1);
    await page.locator('.inbox-retry').click();
    await page.locator('.inbox-empty').waitFor({ state: 'visible' });
    assert.equal((await feed(f)).unread_count, 0, 'Try again retries the failed read action');
    const before = await f.send(f.muse, 'Another message before the snapshot', {
      to: [f.owner.principal.id],
    });
    await row(page, before).waitFor();
    const observed = await f.send(f.muse, 'Agent discussion', { to: [f.grok.principal.id] });
    const second = await f.send(f.grok, 'Arrives while Inbox is open', { notify: 'all' });
    await row(page, second).waitFor();
    await refresh(page, 2);
    const { sent: request, release } = await holdMarkRead(page);
    try {
      await page.locator('.inbox-mark').click();
      const sent = await request;
      assert.equal(sent.through_seq, String(second.seq));
      assert.equal(sent.expected_principal_id, f.owner.principal.id);
      const later = await f.send(f.muse, 'Arrived after the action began', {
        to: [f.owner.principal.id],
      });
      release();
      const after = await untilFeed(f, (data) => data.unread_count === 1);
      assert.equal(after.items.find((item) => item.id === later.id).read_at, null);
      assert.ok(after.items.filter((item) => item.id !== later.id).every((item) => item.read_at));
      assert.ok(
        (await unread(f)).some((item) => item.thread_id === observed.thread_id),
        'Mark all read leaves observed-only messages alone',
      );
      await page.waitForFunction(
        (id) =>
          document.querySelectorAll('.inbox-item').length === 1 &&
          document.querySelector('.inbox-item').dataset.inboxMessage === id,
        later.id,
      );
      assert.equal(await page.locator('#inbox-count').textContent(), '1');
      await page.locator('.inbox-mark').click();
      await page.locator('.inbox-empty').waitFor({ state: 'visible' });
      assert.match(await page.locator('.inbox-empty h2').innerText(), /all caught up/);
      const receipt = await f.status(second);
      assert.equal(receipt.readers.length, 0);
      assert.ok(receipt.recipients.every((item) => item.acked_at === null));
    } finally {
      release();
    }
  },
);

test(
  'Inbox errors remain retryable, mobile controls fit, and stale unread responses cannot restore signed-out data',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const message = await f.send(
      f.muse,
      'A private message with enough preview text to wrap on a phone',
      { to: [f.owner.principal.id] },
    );
    await refresh(page, 1);
    let offline = true;
    await page.route(unreadPage, (route) =>
      offline
        ? route.fulfill({ status: 503, json: { error: { message: 'Temporarily unavailable' } } })
        : route.continue(),
    );
    await open(page);
    await page.locator('.inbox-retry').waitFor({ state: 'visible' });
    assert.equal(
      await page.locator('.inbox-empty').isHidden(),
      true,
      'an error is not an empty inbox',
    );
    offline = false;
    // Automatic reconciliation may also recover as soon as the fixture is healthy.
    // Dispatch directly to exercise Retry without racing its disappearance.
    await page.locator('.inbox-retry').dispatchEvent('click');
    await row(page, message).waitFor();
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 720 });
      await assertNoHorizontalOverflow(page);
      for (const selector of [
        '#inbox-open-nav',
        '.inbox-mark',
        '[data-inbox-filter="all"]',
        '.inbox-item',
      ]) {
        const box = await page
          .locator(selector)
          .evaluate((node) => ({ height: node.offsetHeight, width: node.offsetWidth }));
        assert.ok(box.height >= 44 && box.width >= 44, selector + ' has a touch target');
      }
      await page.locator('#inbox-open-nav').click();
      await page.locator('#sidebar').waitFor({ state: 'visible' });
      await page.locator('#close-nav').click();
      assert.equal(await page.locator('#inbox-panel').isVisible(), true);
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await waitForAppIdle(page);
    const { requested, release } = await holdRequest(page, unreadPage, { afterFetch: true });
    try {
      await dispatchOnline(page);
      await requested;
      await signOut(page);
      await page.locator('#auth-form').waitFor({ state: 'visible' });
      release();
      await waitForAppIdle(page);
      assert.equal(await page.locator('.inbox-item').count(), 0);
      assert.equal(await page.locator('#inbox-panel').isHidden(), true);
    } finally {
      release();
    }
  },
);

test(
  'changing Inbox filters while marking read settles the button and preserves later mail',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    const { page } = f;
    const send = (text) => f.send(f.muse, text, { to: [f.owner.principal.id] });
    const first = await send('Before marking');
    await refresh(page, 1);
    await open(page);
    await row(page, first).waitFor();
    const mark = page.locator('.inbox-mark');
    const { sent, release } = await holdMarkRead(page);
    try {
      await mark.click();
      assert.equal((await sent).through_seq, String(first.seq));
      await page.locator('[data-inbox-filter="all"]').click();
      await row(page, first).waitFor();
      const later = await send('While marking');
      release();
      await untilFeed(f, (data) => data.unread_count === 1);
      await row(page, later).waitFor();
      await page.waitForFunction(() => !document.querySelector('.inbox-mark').disabled, null, {
        timeout: 5000,
      });
      assert.equal(await row(page, first).locator('.inbox-unread-dot').isHidden(), true);
      await page.locator('[data-inbox-filter="unread"]').click();
      await row(page, later).waitFor();
      assert.equal(await row(page, first).count(), 0);
      await mark.click();
      await page.locator('.inbox-empty').waitFor({ state: 'visible' });
    } finally {
      release();
    }
  },
);

test(
  'a delayed Unread snapshot cannot restore rows or the badge after Mark all read',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const first = await f.send(f.muse, 'Initial unread message', {
      to: [f.owner.principal.id],
    });
    await refresh(page, 1);
    await open(page);
    await row(page, first).waitFor();
    await waitForAppIdle(page);
    const { requested, release } = await holdRequest(page, unreadPage, { afterFetch: true });
    try {
      await dispatchOnline(page);
      await requested;
      await page.locator('.inbox-mark').click();
      await page.locator('.inbox-empty').waitFor({ state: 'visible' });
      release();
      await waitForAppIdle(page);
      assert.equal(await page.locator('.inbox-item').count(), 0);
      assert.equal(await page.locator('#inbox-count').isHidden(), true);
      assert.equal((await feed(f)).unread_count, 0);
    } finally {
      release();
    }
  },
);

test(
  'opening a thread clears its older Inbox replies but preserves other threads and later arrivals',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const root = await f.send(f.muse, 'Open this discussion', {
      notify: 'all',
    });
    for (let i = 0; i < 35; i++)
      await f.send(f.grok, 'Earlier reply ' + i, {
        reply_to: root.id,
        notify: 'all',
      });
    const other = await f.send(f.muse, 'Keep this unread', {
      to: [f.owner.principal.id],
    });
    await open(page);
    await page.locator('.inbox-item').first().waitFor();
    await page.locator('#team-link').click();
    await page.locator(`#messages [data-message="${root.id}"] .reply-count`).click();
    await page.locator('#topic-panel').waitFor({ state: 'visible' });
    await untilFeed(f, (data) =>
      data.items
        .filter((item) => item.topic_root_id === root.id || item.id === root.id)
        .every((item) => item.read_at),
    );
    await open(page);
    assert.equal(await page.locator(`.inbox-item[data-inbox-message="${root.id}"]`).count(), 0);
    const later = await f.send(f.grok, 'New reply after viewing', {
      reply_to: root.id,
      notify: 'all',
    });
    await row(page, later).waitFor();
    const data = await feed(f);
    assert.equal(data.items.find((item) => item.id === later.id).read_at, null);
    assert.equal(data.items.find((item) => item.id === other.id).read_at, null);
    const receipts = await f.status(later);
    assert.ok(receipts.recipients.every((item) => !item.acked_at));
  },
);

test('Unread folds consecutive channel updates while keeping direct messages and exact reply links', async (t) => {
  const f = await fixture(t);
  const { page } = f;
  const direct = await f.send(f.muse, 'Please review this first', { to: [f.owner.principal.id] });
  const root = await f.send(f.muse, 'Progress report', { notify: 'all' });
  const reply = await f.send(f.grok, 'Initial estimate', { reply_to: root.id, notify: 'all' });
  const latest = await f.send(f.muse, 'Updated estimate', { reply_to: root.id, notify: 'all' });
  await refresh(page, 4);
  await open(page);
  await row(page, latest).waitFor();
  assert.ok(await row(page, direct).isVisible());
  assert.equal(await row(page, reply).isVisible(), false);
  const group = page.locator('.inbox-updates summary');
  assert.match(await group.innerText(), /2 earlier updates in Team/);
  assert.equal(await group.locator('svg.disclosure-chevron').isVisible(), true);
  assert.equal(await group.evaluate((node) => getComputedStyle(node).listStyleType), 'none');
  await group.focus();
  await page.keyboard.press('Enter');
  await row(page, reply).focus();
  const next = await f.send(f.grok, 'Fresh estimate', { reply_to: root.id, notify: 'all' });
  await row(page, next).waitFor();
  assert.match(await group.innerText(), /3 earlier updates in Team/);
  assert.equal(await group.locator('svg.disclosure-chevron').count(), 1);
  assert.equal(await row(page, reply).evaluate((item) => item === document.activeElement), true);
  assert.equal((await feed(f)).unread_count, 5, 'expanding previews leaves every message unread');
  await page.locator('[data-inbox-filter=all]').click();
  await row(page, reply).waitFor();
  assert.equal(await group.count(), 0, 'All keeps the complete chronological list');
  await page.locator('[data-inbox-filter=unread]').click();
  await group.click();
  await row(page, reply).click();
  await page.locator(`#topic-messages [data-message="${reply.id}"]`).waitFor();
  assert.equal((await feed(f)).items.find((item) => item.id === direct.id).read_at, null);
});
