import { test } from 'node:test';
import { projectChannelFixture } from '../../helpers/chat-browser.mjs';
import { row, open, feed, refresh, untilFeed } from '../../helpers/inbox.mjs';
import assert from 'node:assert/strict';
import { browserTest } from '../../helpers/native-browser.mjs';
import { assertNoHorizontalOverflow } from '../../helpers/browser.mjs';

async function settings(f) {
  await f.signIn();
  await f.page.goto(f.base + '/agents.html#access');
  await f.page.locator('#browser-push').waitFor({ state: 'visible' });
}

test(
  'the Inbox reveals an older root and the exact hidden reply beyond the initial history page',
  { timeout: 60000 },
  async (t) => {
    const f = await projectChannelFixture(t);
    const { page } = f;
    const root = await f.send(f.muse, 'Earlier shared discussion', {
      notify: 'all',
    });
    const reply = await f.send(f.muse, 'The earlier reply to reveal', {
      reply_to: root.id,
      notify: 'all',
    });
    // Both targets must be just outside the first 30-message page.
    for (let index = 0; index < 31; index++) {
      await f.send(f.owner, `Later channel context ${index}`);
      await f.send(f.owner, `Later thread context ${index}`, {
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

browserTest(
  'the mobile conversation header shows the Inbox badge, which opens the Inbox',
  async (f) => {
    const { page } = f;
    await f.start();
    const direct = await f.send(
      f.grok,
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
        gap:
          element.querySelector('[data-inbox-count]').getBoundingClientRect().left -
          element.querySelector('svg').getBoundingClientRect().right,
      }));
      assert.ok(box.gap > 0, 'the unread count must leave the bell visible');
      const heading = await page.locator('.conversation-title').boundingBox();
      assert.ok(
        Math.abs(heading.x + heading.width / 2 - width / 2) <= 1,
        'an unread badge keeps the title centered',
      );
      assert.ok(
        box.height >= 44 && box.width >= 44,
        'the badge has a 44px touch target: ' + JSON.stringify(box),
      );
      await assertNoHorizontalOverflow(page);
    }
    await badge.click();
    await page.locator('#inbox-panel').waitFor({ state: 'visible' });
    await row(page, direct).waitFor();
    assert.match(page.url(), /#view=inbox$/);
    await page.setViewportSize({ width: 320, height: 720 });
    const labels = row(page, direct).locator('.inbox-item-heading :is(strong, .inbox-context)');
    assert.deepEqual(await labels.allInnerTexts(), ['Grok Bot', 'Direct message']);
    assert.ok(
      await labels.evaluateAll((nodes) =>
        nodes.every((node) => node.scrollWidth <= node.clientWidth),
      ),
      'the sender and conversation fit together on a small phone',
    );
    assert.ok(
      await labels.evaluateAll(
        ([name, location]) =>
          location.getBoundingClientRect().top >= name.getBoundingClientRect().bottom,
      ),
      'the location has its own line when the time and scrollbar need room',
    );
    assert.equal((await feed(f)).unread_count, 1, 'opening the Inbox records no reads');
  },
);

browserTest('Settings and Help show the Inbox badge, which opens the Inbox in Chat', async (f) => {
  const { page } = f;
  await f.signIn();
  const message = await f.send(f.muse, 'A message waiting while I read another page', {
    to: [f.owner.principal.id],
  });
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
  await f.send(f.grok, 'Another message for me', { to: [f.owner.principal.id] });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await label(2);
  await page.locator('.topbar [data-inbox-badge]').click();
  await page.waitForURL(f.base + '/#view=inbox');
  await page.locator('#inbox-panel').waitFor({ state: 'visible' });
  await row(page, message).waitFor();
  assert.equal((await feed(f)).unread_count, 2, 'showing the count records no reads');
});

browserTest(
  'loading earlier Inbox messages preserves keyboard context through live refresh and clearing unread',
  async (f) => {
    const { page } = f;
    const messages = [];
    for (let index = 0; index < 25; index++)
      messages.push(
        await f.send(f.grok, `An addressed update ${index}`, {
          to: [f.owner.principal.id],
        }),
      );
    await f.start();
    await refresh(page, 25);
    await open(page);
    await page.waitForFunction(() => document.querySelectorAll('.inbox-item').length === 20);
    await page.locator('.inbox-more').click();
    await page.waitForFunction(() => document.querySelectorAll('.inbox-item').length === 25);
    const selected = row(page, messages[10]);
    await selected.focus();
    const latest = await f.send(f.muse, 'New while browsing earlier notifications', {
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
    assert.equal(await page.evaluate(() => document.activeElement.id), 'waiting-link');
    await page.keyboard.press('Tab');
    assert.equal(
      await page
        .locator('[data-inbox-filter="unread"]')
        .evaluate((element) => element === document.activeElement),
      true,
    );
  },
);

browserTest(
  'returning from changed browser permission settings refreshes the Settings control',
  { timeout: 30000 },
  async (f) => {
    const { page } = f;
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

browserTest(
  'Enable in Settings uses a user gesture, real worker and API binding; live browser permission changes update it',
  async (f) => {
    const { page } = f;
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
    await assertNoHorizontalOverflow(page);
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

browserTest(
  'browser setup exposes worker, key, provider and server-binding failures and recovers with Retry',
  async (f) => {
    const { page } = f;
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
            json: {
              error: { message: 'Notification settings are temporarily unavailable. Try again.' },
            },
          })
        : route.continue(),
    );
    await page.route('**/api/v1/push/subscriptions', async (route) =>
      bindingFailure && route.request().method() === 'POST'
        ? route.fulfill({
            status: 503,
            json: { error: { message: 'Couldn’t save this browser. Try again.' } },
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
