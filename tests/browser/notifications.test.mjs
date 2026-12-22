import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildTestAssets } from '../helpers/frontend.mjs';
import { renderDocumentationPage } from '../../scripts/documentation.mjs';
import { nativeBrowserFixture } from '../helpers/native-browser.mjs';

async function fixture(t) {
  const assetsDirectory = await buildTestAssets(t, {
    prepare: async (publicPath) => {
      const source = 'docs/getting-started.en.md';
      await writeFile(
        join(publicPath, 'guide.html'),
        renderDocumentationPage(await readFile(source, 'utf8'), {
          source,
          output: 'guide.html',
          title: 'Help',
        }),
      );
    },
  });
  return nativeBrowserFixture(t, { assetsDirectory });
}

const row = (page, message) => page.locator(`.inbox-item[data-inbox-message="${message.id}"]`);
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
async function open(page) {
  await page.locator('#inbox-link').click();
  await page.locator('#inbox-panel').waitFor({ state: 'visible' });
  await page.waitForFunction(
    () => document.querySelector('.inbox-list').getAttribute('aria-busy') === 'false',
  );
}
async function settings(f) {
  await f.start();
  await f.page.goto(f.base + '/agents.html#access');
  await f.page.locator('#browser-push').waitFor({ state: 'visible' });
}
async function random(f) {
  await f.start();
  await f.page.locator('#random-link').click();
  await f.page.waitForFunction(
    () => document.querySelector('#thread-title').textContent === 'Random',
  );
}
async function addressed(f) {
  const root = await f.send(f.muse.token.token, 'A shared update for the whole team', {
    thread_id: f.team.id,
    notify: 'all',
  });
  const direct = await f.send(f.grok.token.token, 'A private question for the owner', {
    to: [f.owner.principal.id],
  });
  const reply = await f.send(f.muse.token.token, 'A follow-up in the shared thread', {
    thread_id: f.team.id,
    reply_to: root.id,
    notify: 'all',
  });
  const narrowed = await f.send(f.muse.token.token, 'A question addressed only to another agent', {
    thread_id: f.team.id,
    mentions: [f.grok.principal.id],
  });
  const observed = await f.send(f.muse.token.token, 'An agent-to-agent discussion', {
    to: [f.grok.principal.id],
  });
  const own = await f.send(f.owner.access_key, 'The owner’s own update', {
    thread_id: f.team.id,
    notify: 'all',
  });
  return { root, direct, reply, narrowed, observed, own };
}
async function untilFeed(f, predicate) {
  const deadline = Date.now() + 8000;
  let current;
  do {
    current = await feed(f);
    if (predicate(current)) return current;
    await new Promise((done) => setTimeout(done, 80));
  } while (Date.now() < deadline);
  assert.fail('Notification state did not settle: ' + JSON.stringify(current));
}

test(
  'the Inbox includes only addressed messages and opening it does not record reads',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await random(f);
    const messages = await addressed(f);
    await refresh(page, 3);
    const before = await feed(f);
    assert.deepEqual(
      before.items.map((item) => item.id),
      [messages.reply.id, messages.direct.id, messages.root.id],
    );
    assert.equal(before.unread_count, 3);
    await open(page);
    await row(page, messages.root).waitFor();
    assert.equal(await page.locator('.inbox-item').count(), 3);
    for (const excluded of [messages.narrowed, messages.observed, messages.own])
      assert.equal(await row(page, excluded).count(), 0);
    assert.match(await row(page, messages.reply).innerText(), /Team · Reply/);
    await page.waitForTimeout(1000);
    assert.deepEqual(
      (await feed(f)).items.map((item) => [item.id, item.read_at]),
      before.items.map((item) => [item.id, item.read_at]),
    );
    await row(page, messages.reply).click();
    await page.locator(`#topic-messages .message[data-message="${messages.reply.id}"]`).waitFor();
    assert.equal(await page.locator('#inbox-panel').isHidden(), true);
    assert.equal(
      await page.locator('#topic-root .message').getAttribute('data-message'),
      messages.root.id,
    );
    await untilFeed(
      f,
      (current) => current.items.find((item) => item.id === messages.reply.id).read_at !== null,
    );
    const receipt = await f.status(messages.reply);
    assert.equal(
      receipt.readers.length,
      0,
      'human navigation does not manufacture an agent read receipt',
    );
    assert.ok(
      receipt.recipients.every((item) => item.acked_at === null),
      'human reading leaves deliveries unacknowledged',
    );
  },
);

test(
  'Mark all read uses its snapshot, preserves later messages and does not acknowledge agent work',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await random(f);
    const messages = await addressed(f);
    await refresh(page, 3);
    await open(page);
    await row(page, messages.reply).waitFor();
    let release, requested, body;
    const held = new Promise((done) => {
      release = done;
    });
    const arrived = new Promise((done) => {
      requested = done;
    });
    await page.route(
      '**/api/v1/browser/notifications/read',
      async (route) => {
        body = route.request().postDataJSON();
        requested();
        await held;
        await route.continue();
      },
      { times: 1 },
    );
    try {
      await page.locator('.inbox-mark').click();
      await arrived;
      assert.equal(body.expected_principal_id, f.owner.principal.id);
      assert.equal(body.through_seq, String(messages.reply.seq));
      const later = await f.send(f.grok.token.token, 'Arrived after the clear action began', {
        to: [f.owner.principal.id],
      });
      release();
      const after = await untilFeed(f, (current) => current.unread_count === 1);
      assert.equal(after.items.find((item) => item.id === later.id).read_at, null);
      assert.ok(after.items.filter((item) => item.id !== later.id).every((item) => item.read_at));
      await refresh(page, 1);
      const receipt = await f.status(messages.root);
      assert.equal(receipt.readers.length, 0);
      assert.ok(receipt.recipients.every((item) => item.acked_at === null));
      const response = await page.request.get(f.base + '/api/v1/browser/unread');
      const unread = (await response.json()).conversations;
      assert.ok(
        unread.some((item) => item.thread_id === messages.observed.thread_id),
        'observed-only messages are not swept into Mark all read',
      );
    } finally {
      release();
    }
  },
);

test(
  'the Inbox reveals an older root and the exact hidden reply beyond the initial history page',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await random(f);
    const root = await f.send(f.muse.token.token, 'Earlier shared discussion', {
      thread_id: f.team.id,
      notify: 'all',
    });
    const reply = await f.send(f.muse.token.token, 'The earlier reply to reveal', {
      thread_id: f.team.id,
      reply_to: root.id,
      notify: 'all',
    });
    for (let index = 0; index < 55; index++) {
      await f.send(f.owner.access_key, `Later channel context ${index}`, { thread_id: f.team.id });
      await f.send(f.owner.access_key, `Later thread context ${index}`, {
        thread_id: f.team.id,
        reply_to: root.id,
      });
    }
    await refresh(page, 2);
    await open(page);
    await row(page, root).click();
    const rootElement = page.locator(`#topic-root .message[data-message="${root.id}"]`);
    await rootElement.waitFor();
    assert.equal(await rootElement.evaluate((element) => document.activeElement === element), true);
    // Opening the thread read its replies, so the reply is listed under All.
    await open(page);
    await page.locator('[data-inbox-filter="all"]').click();
    await row(page, reply).click();
    const replyElement = page.locator(`#topic-messages .message[data-message="${reply.id}"]`);
    await replyElement.waitFor();
    const revealed = await replyElement.evaluate((element) => {
      const pane = element.closest('.topic-scroll').getBoundingClientRect(),
        box = element.getBoundingClientRect();
      return { focused: document.activeElement === element, offset: box.top - pane.top };
    });
    assert.equal(revealed.focused, true);
    assert.ok(
      revealed.offset >= 0 && revealed.offset < 40,
      'the requested reply begins inside the visible thread',
    );
  },
);

test(
  'the mobile conversation header shows the Inbox badge, which opens the Inbox',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await random(f);
    const direct = await f.send(
      f.muse.token.token,
      'A mobile notification with enough preview to wrap neatly',
      { to: [f.owner.principal.id] },
    );
    await refresh(page, 1);
    const badge = page.locator('.mobile-inbox-badge');
    assert.equal(await badge.isVisible(), false, 'desktop uses the sidebar Inbox link');
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 720 });
      await badge.waitFor({ state: 'visible' });
      assert.equal(await badge.getAttribute('aria-label'), 'Inbox, 1 unread');
      assert.equal(await badge.locator('[data-inbox-count]').textContent(), '1');
      const box = await badge.evaluate((element) => ({
        width: element.offsetWidth,
        height: element.offsetHeight,
      }));
      assert.ok(
        box.height >= 44 && box.width >= 44,
        'the badge has a 44px touch target: ' + JSON.stringify(box),
      );
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
        false,
      );
    }
    await badge.click();
    await page.locator('#inbox-panel').waitFor({ state: 'visible' });
    await row(page, direct).waitFor();
    assert.match(page.url(), /#view=inbox$/);
    assert.equal((await feed(f)).unread_count, 1, 'opening the Inbox records no reads');
  },
);

test(
  'Settings and Help show the Inbox badge, which opens the Inbox in Chat',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await random(f);
    const message = await f.send(
      f.muse.token.token,
      'A message waiting while I read another page',
      { to: [f.owner.principal.id] },
    );
    const label = (count) =>
      page.waitForFunction(
        (count) =>
          document.querySelector('.topbar [data-inbox-badge]')?.getAttribute('aria-label') ===
          `Inbox, ${count} unread`,
        count,
      );
    for (const path of ['/agents.html#access', '/guide.html']) {
      await page.goto(f.base + path);
      await label(1);
      assert.equal(
        await page.locator('.topbar [data-inbox-badge]').isVisible(),
        true,
        path + ' shows the badge',
      );
      assert.equal(await page.locator('.topbar [data-inbox-count]').textContent(), '1');
    }
    await f.send(f.grok.token.token, 'Another message for me', { to: [f.owner.principal.id] });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await label(2);
    await page.locator('.topbar [data-inbox-badge]').click();
    await page.waitForURL(f.base + '/#view=inbox');
    await page.locator('#inbox-panel').waitFor({ state: 'visible' });
    await row(page, message).waitFor();
    assert.equal((await feed(f)).unread_count, 2, 'showing the count records no reads');
  },
);

test(
  'opening an Inbox message marks it seen, even in an embedded host without document focus',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await page.addInitScript(() =>
      Object.defineProperty(document, 'hasFocus', { value: () => false, configurable: true }),
    );
    const message = await f.send(f.muse.token.token, 'Read this after following its notification', {
      to: [f.owner.principal.id],
    });
    await f.start();
    await refresh(page, 1);
    await open(page);
    await row(page, message).waitFor();
    assert.equal(
      (await feed(f)).unread_count,
      1,
      'opening the Inbox alone does not read its messages',
    );
    await row(page, message).click();
    await page.locator(`#messages .message[data-message="${message.id}"]`).waitFor();
    await untilFeed(f, (current) => current.unread_count === 0);
  },
);

test(
  'loading earlier Inbox messages preserves keyboard context through live refresh and clearing unread',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await random(f);
    const messages = [];
    for (let index = 0; index < 25; index++)
      messages.push(
        await f.send(f.grok.token.token, `An addressed update ${index}`, {
          to: [f.owner.principal.id],
        }),
      );
    await refresh(page, 25);
    await open(page);
    await page.waitForFunction(() => document.querySelectorAll('.inbox-item').length === 20);
    await page.locator('.inbox-more').click();
    await page.waitForFunction(() => document.querySelectorAll('.inbox-item').length === 25);
    const selected = row(page, messages[10]);
    await selected.focus();
    const latest = await f.send(f.muse.token.token, 'New while browsing earlier notifications', {
      to: [f.owner.principal.id],
    });
    await refresh(page, 26);
    await row(page, latest).waitFor();
    assert.equal(await selected.evaluate((element) => element === document.activeElement), true);
    assert.equal(await page.locator('#inbox-panel').isVisible(), true);
    assert.equal(
      await page.locator('.inbox-item').count(),
      25,
      'background refresh preserves the current bounded page size',
    );
    await page.locator('.inbox-mark').click();
    await untilFeed(f, (data) => data.unread_count === 0);
    await page.locator('.inbox-empty').waitFor({ state: 'visible' });
    assert.equal(await page.locator('.inbox-mark').isDisabled(), true);
    assert.equal(
      await page.evaluate(() => document.activeElement.id),
      'inbox-title',
      'a disabled Mark all read control leaves deliberate keyboard focus',
    );
    await page.keyboard.press('Tab');
    assert.equal(
      await page
        .locator('[data-inbox-filter="unread"]')
        .evaluate((element) => element === document.activeElement),
      true,
    );
  },
);

test(
  'returning from changed browser permission settings refreshes the Settings control',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await settings(f);
    await page.evaluate(() => {
      window.fixtureNotificationPermission = 'denied';
      Object.defineProperty(Notification, 'permission', {
        configurable: true,
        get: () => window.fixtureNotificationPermission,
      });
      window.dispatchEvent(new Event('focus'));
    });
    await page.waitForFunction(
      () => document.querySelector('#browser-push-button').textContent === 'How to allow',
    );
    assert.match(await page.locator('#browser-push-status').textContent(), /blocked/);
    await page.locator('#browser-push-button').click();
    assert.equal(await page.locator('#browser-push-help').isVisible(), true);
    assert.match(await page.locator('#browser-push-help').textContent(), /Notifications → Allow/);
    await page.evaluate(() => {
      window.fixtureNotificationPermission = 'granted';
      window.dispatchEvent(new Event('focus'));
    });
    await page.waitForFunction(
      () => document.querySelector('#browser-push-button').textContent === 'Enable',
    );
    assert.equal(await page.locator('#browser-push-button').isEnabled(), true);
    assert.equal(await page.locator('#browser-push-help').isHidden(), true);
  },
);

async function browserPushFixture(page, origin, permission = 'prompt') {
  // Control the native permission so both browsers exercise the same journey.
  const cdp = await page.context().newCDPSession(page);
  const { targetInfo } = await cdp.send('Target.getTargetInfo');
  const setPermission = (setting) =>
    cdp.send('Browser.setPermission', {
      permission: { name: 'notifications' },
      setting,
      origin,
      browserContextId: targetInfo.browserContextId,
    });
  await setPermission(permission);
  await page.addInitScript(() => {
    window.browserPushFixture = {
      subscribe: 0,
      unsubscribe: 0,
      prompts: 0,
      failure: null,
      current: null,
    };
    const state = window.browserPushFixture;
    const encoded = (bytes) =>
      btoa(String.fromCharCode(...new Uint8Array(bytes)))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
    PushManager.prototype.getSubscription = async () => state.current;
    PushManager.prototype.subscribe = async (options) => {
      state.subscribe++;
      if (state.failure === 'provider')
        throw new DOMException('Browser provider unavailable', 'AbortError');
      const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
        'deriveBits',
      ]);
      const keys = {
        p256dh: encoded(await crypto.subtle.exportKey('raw', pair.publicKey)),
        auth: encoded(crypto.getRandomValues(new Uint8Array(16))),
      };
      const subscription = {
        endpoint: 'https://fcm.googleapis.com/openrelay-test/' + crypto.randomUUID(),
        options,
        toJSON: () => ({ endpoint: subscription.endpoint, keys }),
        async unsubscribe() {
          state.unsubscribe++;
          if (state.current === subscription) state.current = null;
          return true;
        },
      };
      state.current = subscription;
      return subscription;
    };
    Notification.requestPermission = () => {
      state.prompts++;
      state.gesture = navigator.userActivation.isActive;
      return new Promise((resolve) => {
        state.resolvePermission = resolve;
      });
    };
  });
  return setPermission;
}

test(
  'Enable in Settings uses a user gesture, real worker and API binding; live browser permission changes update it',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const setPermission = await browserPushFixture(page, f.base);
    await settings(f);
    const button = page.locator('#browser-push-button');
    const state = (value) =>
      page.waitForFunction(
        (value) => document.querySelector('#browser-push').dataset.state === value,
        value,
      );
    assert.equal(await page.evaluate(() => Notification.permission), 'default');
    assert.equal(await page.evaluate(() => window.browserPushFixture.prompts), 0);
    await button.click();
    assert.equal(await page.evaluate(() => window.browserPushFixture.gesture), true);
    await setPermission('granted');
    await page.evaluate(() => window.browserPushFixture.resolvePermission('granted'));
    await state('on');
    assert.equal(await button.textContent(), 'Turn off');
    assert.equal(
      await page.evaluate(() =>
        navigator.serviceWorker.ready.then((registration) => Boolean(registration.active)),
      ),
      true,
    );
    assert.equal(
      f.app.database.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count,
      1,
      'real authenticated API accepted the subscription',
    );
    await setPermission('denied');
    await state('blocked');
    assert.equal(await button.textContent(), 'How to allow');
    await button.click();
    assert.equal(await page.locator('#browser-push-help').isVisible(), true);
    assert.match(await page.locator('#browser-push-status').textContent(), /site settings/);
    await setPermission('granted');
    await state('on');
    assert.equal(
      await page.evaluate(() => window.browserPushFixture.prompts),
      1,
      'permission changes never trigger an extra prompt',
    );
    await button.click();
    await state('off');
    assert.equal(
      f.app.database.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count,
      0,
    );
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok((await button.boundingBox()).height >= 44);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
    );
    await page.reload();
    await page.locator('#browser-push').waitFor({ state: 'visible' });
    await page.waitForFunction(
      () => document.querySelector('#browser-push').dataset.state === 'off',
    );
    assert.equal(
      await button.textContent(),
      'Enable',
      'off survives page reload despite granted permission',
    );
    assert.equal(await page.evaluate(() => window.browserPushFixture.subscribe), 0);
  },
);

test(
  'browser setup exposes worker, key, provider and server-binding failures and recovers with Retry',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await browserPushFixture(page, f.base, 'granted');
    await settings(f);
    await page.evaluate(() => {
      const register = navigator.serviceWorker.register.bind(navigator.serviceWorker);
      navigator.serviceWorker.register = (...args) =>
        window.browserPushFixture.failure === 'worker'
          ? Promise.reject(new Error('Couldn’t start browser notifications. Try again.'))
          : register(...args);
    });
    let keyFailure = false,
      bindingFailure = false;
    await page.route('**/api/v1/push/key?*', async (route) =>
      keyFailure
        ? route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({
              error: { message: 'Notification settings are temporarily unavailable. Try again.' },
            }),
          })
        : route.continue(),
    );
    await page.route('**/api/v1/push/subscriptions', async (route) =>
      bindingFailure && route.request().method() === 'POST'
        ? route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: { message: 'Couldn’t save this browser. Try again.' } }),
          })
        : route.continue(),
    );
    for (const failure of ['worker', 'key', 'provider', 'binding']) {
      keyFailure = failure === 'key';
      bindingFailure = failure === 'binding';
      await page.evaluate((value) => {
        window.browserPushFixture.failure = value;
      }, failure);
      await page.locator('#browser-push-button').click();
      await page.waitForFunction(
        () => document.querySelector('#browser-push').dataset.state === 'error',
      );
      assert.equal(await page.locator('#browser-push-button').textContent(), 'Retry');
      assert.equal(await page.locator('#browser-push-button').isEnabled(), true);
      assert.equal(await page.locator('#browser-push').getAttribute('aria-busy'), 'false');
      assert.equal(
        f.app.database.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count,
        0,
        failure + ' never falsely reports a saved subscription',
      );
      assert.equal(await page.evaluate(() => window.browserPushFixture.current), null);
    }
    keyFailure = bindingFailure = false;
    await page.evaluate(() => {
      window.browserPushFixture.failure = null;
    });
    await page.locator('#browser-push-button').click();
    await page.waitForFunction(
      () => document.querySelector('#browser-push').dataset.state === 'on',
    );
    assert.equal(
      f.app.database.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count,
      1,
    );
  },
);
