import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomChannelFixture as fixture } from '../helpers/chat-browser.mjs';
import { waitForAppIdle } from '../helpers/native-browser.mjs';

const row = (page, message) => page.locator(`.inbox-item[data-inbox-message="${message.id}"]`);
async function open(page) {
  await page.locator('#inbox-link').click();
  await page.locator('#inbox-panel').waitFor({ state: 'visible' });
  await page.waitForFunction(
    () => document.querySelector('.inbox-list').getAttribute('aria-busy') === 'false',
  );
}
async function feed(f) {
  const response = await f.page.request.get(f.base + '/api/v1/browser/notifications?limit=100');
  assert.equal(response.status(), 200);
  return response.json();
}
async function refresh(page, count) {
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForFunction(
    (count) =>
      document.querySelector('#inbox-link').getAttribute('aria-label') ===
      (count ? `Inbox, ${count} unread` : 'Inbox'),
    count,
  );
}
async function untilFeed(f, predicate) {
  let current;
  for (let count = 0; count < 100; count++) {
    current = await feed(f);
    if (predicate(current)) return current;
    await new Promise((done) => setTimeout(done, 80));
  }
  assert.fail('Feed did not settle: ' + JSON.stringify(current));
}

test(
  'Inbox shares addressed notifications, keeps previews unread and opens exact replies and DMs without losing drafts',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const root = await f.send(f.muse.token.token, 'A shared update', {
      thread_id: f.team.id,
      notify: 'all',
    });
    const reply = await f.send(f.grok.token.token, 'The exact reply to open', {
      thread_id: f.team.id,
      reply_to: root.id,
      notify: 'all',
    });
    const dm = await f.send(f.muse.token.token, 'A direct question', {
      to: [f.owner.principal.id],
    });
    const excluded = await f.send(f.muse.token.token, 'Only another agent needs this', {
      thread_id: f.team.id,
      mentions: [f.grok.principal.id],
    });
    await page.locator('#main-message').fill('Keep this Random draft');
    await refresh(page, 3);
    await open(page);
    await row(page, reply).waitFor();
    assert.equal(await page.locator('.inbox-item').count(), 3);
    assert.equal(await row(page, excluded).count(), 0);
    assert.match(await row(page, reply).innerText(), /Team · Reply/);
    assert.match(page.url(), /#view=inbox$/);
    await page.waitForTimeout(1000);
    assert.ok(
      (await feed(f)).items.every((item) => item.read_at === null),
      'previews are not reads',
    );
    const receipts = await f.status(reply);
    assert.equal(receipts.readers.length, 0);
    assert.ok(receipts.recipients.every((item) => !item.acked_at));
    await page.reload();
    await page.locator('#inbox-panel').waitFor({ state: 'visible' });
    await row(page, reply).waitFor();
    await row(page, reply).click();
    await page.locator(`#topic-messages .message[data-message="${reply.id}"]`).waitFor();
    assert.equal(await page.locator('#topic-root .message').getAttribute('data-message'), root.id);
    assert.equal(await page.locator('#inbox-panel').isHidden(), true);
    await untilFeed(f, (data) => data.items.find((item) => item.id === reply.id)?.read_at);
    await page.locator('#random-link').click();
    await page.waitForFunction(
      () => document.querySelector('#thread-title').textContent === 'Random',
    );
    assert.equal(await page.locator('#main-message').inputValue(), 'Keep this Random draft');
    await open(page);
    await row(page, dm).click();
    await page.locator(`#messages .message[data-message="${dm.id}"]`).waitFor();
    assert.equal(await page.locator('#topic-panel').isHidden(), true);
  },
);

test(
  'Unread uses server pagination beyond the latest 100 read messages and All reports its bounded window honestly',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const oldest = await f.send(f.muse.token.token, 'An older unread question', {
      to: [f.owner.principal.id],
    });
    const recent = [];
    for (let index = 0; index < 105; index++)
      recent.push(
        await f.send(f.grok.token.token, `Already read update ${index}`, {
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
    const first = await f.send(f.muse.token.token, 'Addressed before clearing', {
      to: [f.owner.principal.id],
    });
    await refresh(page, 1);
    await open(page);
    await row(page, first).waitFor();
    await page.route(
      '**/api/v1/browser/notifications/read',
      (route) =>
        route.fulfill({
          status: 503,
          json: { error: { message: 'The read update is unavailable.' } },
        }),
      { times: 1 },
    );
    await page.locator('.inbox-mark').click();
    await page.locator('.inbox-retry').waitFor({ state: 'visible' });
    assert.equal((await feed(f)).unread_count, 1);
    await page.locator('.inbox-retry').click();
    await page.locator('.inbox-empty').waitFor({ state: 'visible' });
    assert.equal((await feed(f)).unread_count, 0, 'Try again retries the failed read action');
    const before = await f.send(f.muse.token.token, 'Another message before the snapshot', {
      to: [f.owner.principal.id],
    });
    await row(page, before).waitFor();
    const second = await f.send(f.grok.token.token, 'Arrives while Inbox is open', {
      to: [f.owner.principal.id],
    });
    await row(page, second).waitFor();
    await refresh(page, 2);
    let release, entered, sent;
    const held = new Promise((done) => {
        release = done;
      }),
      waiting = new Promise((done) => {
        entered = done;
      });
    await page.route(
      '**/api/v1/browser/notifications/read',
      async (route) => {
        sent = route.request().postDataJSON();
        entered();
        await held;
        await route.continue();
      },
      { times: 1 },
    );
    try {
      await page.locator('.inbox-mark').click();
      await waiting;
      assert.equal(sent.through_seq, String(second.seq));
      assert.equal(sent.expected_principal_id, f.owner.principal.id);
      const later = await f.send(f.muse.token.token, 'Arrived after the action began', {
        to: [f.owner.principal.id],
      });
      release();
      await untilFeed(f, (data) => data.unread_count === 1);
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
      const receipt = await f.status(first);
      assert.equal(receipt.readers.length, 0);
      assert.ok(receipt.recipients.every((item) => !item.acked_at));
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
      f.muse.token.token,
      'A private message with enough preview text to wrap on a phone',
      { to: [f.owner.principal.id] },
    );
    await refresh(page, 1);
    await page.route('**/api/v1/browser/notifications?*', (route) =>
      new URL(route.request().url()).searchParams.get('unread_only') === 'true'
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
    await page.unroute('**/api/v1/browser/notifications?*');
    // Automatic reconciliation may also recover as soon as the fixture is healthy.
    // Dispatch directly to exercise Retry without racing its disappearance.
    await page.locator('.inbox-retry').dispatchEvent('click');
    await row(page, message).waitFor();
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 720 });
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
        false,
      );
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
    let release, entered;
    const held = new Promise((done) => {
        release = done;
      }),
      waiting = new Promise((done) => {
        entered = done;
      });
    await page.route('**/api/v1/browser/notifications?*', async (route) => {
      if (new URL(route.request().url()).searchParams.get('unread_only') !== 'true') {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      entered();
      await held;
      await route.fulfill({ response });
    });
    try {
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await waiting;
      await page.locator('#logout').click();
      await page.locator('#auth-form').waitFor({ state: 'visible' });
      release();
      await page.waitForTimeout(200);
      assert.equal(await page.locator('.inbox-item').count(), 0);
      assert.equal(await page.locator('#inbox-panel').isHidden(), true);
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
    const first = await f.send(f.muse.token.token, 'Initial unread message', {
      to: [f.owner.principal.id],
    });
    await refresh(page, 1);
    await open(page);
    await row(page, first).waitFor();
    await waitForAppIdle(page);
    let releaseOld, enteredOld, completeOld;
    const heldOld = new Promise((done) => {
        releaseOld = done;
      }),
      waitingOld = new Promise((done) => {
        enteredOld = done;
      }),
      finishedOld = new Promise((done) => {
        completeOld = done;
      });
    let captured = false;
    await page.route('**/api/v1/browser/notifications?*', async (route) => {
      if (captured || new URL(route.request().url()).searchParams.get('unread_only') !== 'true') {
        await route.continue();
        return;
      }
      captured = true;
      const response = await route.fetch();
      enteredOld();
      await heldOld;
      await route.fulfill({ response });
      completeOld();
    });
    try {
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await waitingOld;
      await page.locator('.inbox-mark').click();
      await page.locator('.inbox-empty').waitFor({ state: 'visible' });
      releaseOld();
      await finishedOld;
      await waitForAppIdle(page);
      assert.equal(await page.locator('.inbox-item').count(), 0);
      assert.equal(await page.locator('#inbox-count').isHidden(), true);
      assert.equal((await feed(f)).unread_count, 0);
    } finally {
      releaseOld();
    }
  },
);

test(
  'opening a thread clears its older Inbox replies but preserves other threads and later arrivals',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const root = await f.send(f.muse.token.token, 'Open this discussion', {
      thread_id: f.team.id,
      notify: 'all',
    });
    for (let i = 0; i < 35; i++)
      await f.send(f.grok.token.token, 'Earlier reply ' + i, {
        thread_id: f.team.id,
        reply_to: root.id,
        notify: 'all',
      });
    const other = await f.send(f.muse.token.token, 'Keep this unread', {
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
    const later = await f.send(f.grok.token.token, 'New reply after viewing', {
      thread_id: f.team.id,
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
