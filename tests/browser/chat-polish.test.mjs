import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  nativeBrowserFixture as fixture,
  trackRequests,
  waitForAppIdle,
} from '../helpers/native-browser.mjs';

// Holds the next request whose path matches until released.
async function hold(page, matches) {
  const reached = Promise.withResolvers(),
    released = Promise.withResolvers();
  await page.route(
    (url) => matches(url),
    async (route) => {
      reached.resolve();
      await released.promise;
      await route.continue();
    },
    { times: 1 },
  );
  return { reached: reached.promise, release: released.resolve };
}
// Records every Web Animations effect, with the element it ran on.
async function recordAnimations(page) {
  await page.addInitScript(() => {
    window.recordedAnimations = [];
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (frames, options) {
      window.recordedAnimations.push({
        className: typeof this.className === 'string' ? this.className : '',
        id: this.id,
        frames,
        options,
      });
      return animate.call(this, frames, options);
    };
  });
}
const style = (locator, property) =>
  locator.evaluate((element, property) => getComputedStyle(element)[property], property);
const row = (page, message, scope = '#messages') =>
  page.locator(`${scope} .message[data-message="${message.id}"]`);

test(
  'the round send button is muted when empty, blue with text, and keeps its name',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const root = await f.send(f.muse.token.token, 'A thread to answer', { thread_id: f.team.id });
    await f.start();
    const send = page.locator('#main-send');
    assert.equal(
      await page
        .locator('#main-composer')
        .getByRole('button', { name: 'Send', exact: true })
        .getAttribute('id'),
      'main-send',
      'the icon button is still named Send',
    );
    assert.equal(await send.isDisabled(), true);
    const box = await send.boundingBox();
    assert.ok(Math.abs(box.width - box.height) < 1, 'the send button is round');
    assert.equal(await style(send, 'borderTopLeftRadius'), '999px');
    assert.equal(await style(send, 'backgroundColor'), 'rgb(231, 229, 228)', 'muted when empty');
    await page.locator('#main-message').fill('Ready to go');
    assert.equal(await send.isEnabled(), true);
    await page.waitForFunction(
      () =>
        getComputedStyle(document.querySelector('#main-send')).backgroundColor ===
        'rgb(36, 91, 214)',
    );
    assert.equal(await send.innerText(), 'Send');
    // The input grows with its text up to about 40% of the window, then scrolls.
    const input = page.locator('#main-message');
    const single = (await input.boundingBox()).height;
    await input.fill(Array.from({ length: 40 }, (_, index) => `Line ${index}`).join('\n'));
    const tall = (await input.boundingBox()).height;
    assert.ok(tall > single * 3, 'the input grows');
    assert.ok(tall <= 900 * 0.4 + 1, `the input stops near 40% of the window (${tall}px)`);
    await input.fill('');
    assert.ok(Math.abs((await input.boundingBox()).height - single) < 1, 'and shrinks back');
    await page.locator(`[data-action="open-topic"][data-id="${root.id}"]`).click();
    await page.locator('#topic-root .message').waitFor();
    assert.equal(
      await page
        .locator('#topic-composer')
        .getByRole('button', { name: 'Reply', exact: true })
        .getAttribute('id'),
      'topic-send',
    );
    assert.equal(await page.locator('#topic-send').isDisabled(), true);
    await page.locator('#topic-message').fill('A reply');
    assert.equal(await page.locator('#topic-send').isEnabled(), true);
  },
);

test(
  'a slow send shows at once in its final place, and its saved row replaces it without a shift',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const earlier = await f.send(f.owner.access_key, 'An earlier message from me', {
      thread_id: f.team.id,
    });
    // Hold the two clocks on opposite sides of a minute, including on runs near midnight.
    const sentAt = '2026-11-19T12:34:59.000Z';
    f.app.database.prepare('UPDATE messages SET created_at=? WHERE id=?').run(sentAt, earlier.id);
    f.app.database.exec(`CREATE TEMP TRIGGER confirm_next_minute AFTER INSERT ON messages
      BEGIN UPDATE messages SET created_at='2026-11-19T12:35:00.000Z' WHERE id=NEW.id; END`);
    await page.clock.setFixedTime(new Date(sentAt));
    await f.start();
    await page.evaluate(() => {
      window.shifts = [];
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries())
          if (!entry.hadRecentInput)
            window.shifts.push({
              value: entry.value,
              sources: entry.sources.map((source) => ({
                node: source.node?.className || source.node?.nodeName,
                from: source.previousRect.toJSON(),
                to: source.currentRect.toJSON(),
              })),
            });
      }).observe({ type: 'layout-shift' });
    });
    const posted = await hold(page, (url) => url.pathname === '/api/v1/messages');
    await page.locator('#main-message').fill('A slow but steady message');
    await page.locator('#main-message').press('Enter');
    await posted.reached;
    const pending = page.locator('#messages .message.is-pending');
    await pending.waitFor();
    assert.equal(await style(pending, 'opacity'), '0.7');
    assert.equal(await pending.locator('.message-send-state').innerText(), '');
    await pending.locator('.message-send-state', { hasText: 'Sending…' }).waitFor();
    const before = await pending.boundingBox();
    assert.equal(
      await pending.evaluate((element) => element.classList.contains('is-same-minute')),
      true,
    );
    const saved = page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/v1/messages',
    );
    posted.release();
    const message = (await (await saved).json()).message;
    await row(page, message).waitFor();
    await pending.waitFor({ state: 'detached' });
    const after = await row(page, message).boundingBox();
    assert.equal(message.created_at, '2026-11-19T12:35:00.000Z');
    const stamp = row(page, message).locator('.message-meta time');
    assert.equal(await stamp.getAttribute('datetime'), message.created_at);
    assert.equal(await style(stamp, 'opacity'), '1');
    assert.ok(Math.abs(after.y - before.y) < 1, 'the saved row is where the preview was');
    assert.ok(Math.abs(after.height - before.height) < 1, 'and the same height');
    await page.waitForTimeout(300);
    assert.equal(
      await row(page, message).evaluate((element) => getComputedStyle(element).opacity),
      '1',
    );
    assert.deepEqual(await page.evaluate(() => window.shifts), [], 'no layout shift');
  },
);

test(
  'sending from earlier history still checks the saved messages revealed at the end',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    for (let i = 1; i <= 28; i++)
      await f.send(f.owner.access_key, 'Earlier item ' + i + '\nwith context\nand detail', {
        thread_id: f.team.id,
      });
    const latest = await f.send(f.owner.access_key, 'Still here', { thread_id: f.team.id });
    await f.start();
    await page.locator('#main-message').fill('Jumping to the end');
    await page.locator('#message-scroll').evaluate((pane) => {
      pane.scrollTop = 0;
    });
    await page.locator('#jump-latest').waitFor();
    const posted = await hold(page, (url) => url.pathname === '/api/v1/messages');
    try {
      const receipts = page.waitForRequest('**/api/v1/threads/' + f.team.id + '/receipts?*');
      await page.locator('#main-message').press('Enter');
      await posted.reached;
      await page.locator('#messages .message.is-pending').waitFor();
      const ids = new URL((await receipts).url()).searchParams.get('message_ids');
      assert.ok(ids.split(',').includes(latest.id));
      assert.equal(await page.locator('#jump-latest').isHidden(), true);
    } finally {
      posted.release();
    }
    await page.locator('#messages .message.is-pending').waitFor({ state: 'detached' });
  },
);

test(
  'jump to latest floats once the reader is a screen up and glides back, instantly under reduced motion',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    for (let index = 0; index < 30; index++)
      await f.send(
        f.grok.token.token,
        `Line ${index}. ` + 'Enough words to make this transcript several screens tall. '.repeat(8),
        { thread_id: f.team.id },
      );
    await f.start();
    const jump = page.locator('#jump-latest'),
      scroll = page.locator('#message-scroll');
    assert.equal(await jump.isHidden(), true);
    const paneBefore = await scroll.boundingBox();
    await scroll.evaluate((element) => {
      element.scrollTop = element.scrollHeight - element.clientHeight * 2.5;
    });
    await jump.waitFor();
    assert.equal(await jump.getAttribute('aria-label'), 'Jump to latest');
    assert.equal(await jump.locator('[data-jump-count]').isHidden(), true, 'an arrow alone');
    assert.deepEqual(await scroll.boundingBox(), paneBefore, 'it never resizes the transcript');
    const box = await jump.boundingBox();
    assert.ok(
      box.y + box.height < paneBefore.y + paneBefore.height,
      'it floats over the transcript',
    );
    await jump.click();
    await jump.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => {
      const element = document.querySelector('#message-scroll');
      return element.scrollHeight - element.scrollTop - element.clientHeight < 5;
    });
    await scroll.evaluate((element) => {
      element.scrollTop = element.scrollHeight - element.clientHeight * 1.5;
    });
    await page.waitForTimeout(150);
    assert.equal(await jump.isHidden(), true, 'within a screen of the end it stays hidden');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await scroll.evaluate((element) => {
      element.scrollTop = 0;
    });
    await jump.waitFor();
    await jump.click();
    assert.ok(
      await scroll.evaluate(
        (element) => element.scrollHeight - element.scrollTop - element.clientHeight < 5,
      ),
      'reduced motion jumps at once',
    );
  },
);

test(
  'on a phone, a tapped or focused message shows its actions in a floating bar that takes no space',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const messages = [];
    for (const text of ['First thought.', 'Second thought.', 'The latest thought.'])
      messages.push(await f.send(f.muse.token.token, text, { thread_id: f.team.id }));
    await page.setViewportSize({ width: 390, height: 844 });
    await f.start();
    const entry = (message) =>
        page.locator(`#messages > .topic-entry[data-message="${message.id}"]`),
      add = (message) => row(page, message).locator('.reaction-add-inline'),
      task = (message) => row(page, message).locator('.message-task-touch'),
      reply = (message) => entry(message).locator('.reply-count'),
      opacity = (locator) => style(locator, 'opacity');
    const shown = (locator) =>
      locator.evaluate(
        (element) =>
          new Promise((done) => {
            const check = () =>
              getComputedStyle(element).opacity === '1' ? done(true) : requestAnimationFrame(check);
            check();
          }),
      );
    await add(messages[0]).waitFor({ state: 'attached' });
    for (const message of messages) {
      for (const control of [add(message), task(message), reply(message)]) {
        assert.equal(await opacity(control), '0', 'actions wait for a tap, the latest included');
        assert.equal(await style(control, 'pointerEvents'), 'none');
      }
      assert.equal(
        (await row(page, message).locator('.message-reactions').boundingBox()).height,
        0,
        'and take no space',
      );
    }
    const before = await entry(messages[0]).boundingBox(),
      list = await page.locator('#messages').boundingBox();
    await row(page, messages[0]).locator('.message-text').click();
    for (const control of [add(messages[0]), task(messages[0]), reply(messages[0])])
      await shown(control);
    assert.deepEqual(await entry(messages[0]).boundingBox(), before, 'revealing moves nothing');
    assert.deepEqual(await page.locator('#messages').boundingBox(), list);
    const bar = await add(messages[0]).boundingBox(),
      chip = await reply(messages[0]).boundingBox();
    assert.ok(bar.y + bar.height <= before.y + 12, 'the bar floats above the message');
    assert.ok(Math.abs(bar.y - chip.y) < 2 && chip.x > bar.x, 'with Reply beside it');
    assert.notEqual(
      await entry(messages[0]).evaluate(
        (element) => getComputedStyle(element, ':after').backgroundColor,
      ),
      'rgba(0, 0, 0, 0)',
      'and its message is highlighted',
    );
    await add(messages[0]).click();
    await page.locator('#emoji-picker').waitFor();
    await page.keyboard.press('Escape');
    await row(page, messages[1]).locator('.message-text').click();
    await shown(add(messages[1]));
    await page.waitForFunction(
      (id) =>
        getComputedStyle(
          document.querySelector(`#messages .message[data-message="${id}"] .reaction-add-inline`),
        ).opacity === '0',
      messages[0].id,
    );
    // A second tap on the message puts its actions away.
    await row(page, messages[1]).locator('.message-text').click();
    await page.waitForFunction(
      (id) =>
        getComputedStyle(
          document.querySelector(`#messages .message[data-message="${id}"] .reaction-add-inline`),
        ).opacity === '0',
      messages[1].id,
    );
    // Hidden buttons stay in the tab order and show while focused.
    await task(messages[0]).focus();
    assert.equal(
      await task(messages[0]).evaluate((element) => document.activeElement === element),
      true,
    );
    await shown(task(messages[0]));
    await shown(reply(messages[0]));
    // Reply keeps opening the thread.
    await reply(messages[0]).click();
    await page.locator('#topic-root .message').waitFor();
  },
);

test(
  'on a touch phone, receipts show on my latest message and on a tapped or focused one',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t);
    const other = await f.send(f.muse.token.token, 'A message from Muse.', {
      thread_id: f.team.id,
    });
    const earlier = await f.send(f.owner.access_key, 'My earlier note.', { thread_id: f.team.id });
    await f.send(f.grok.token.token, 'Grok in between.', { thread_id: f.team.id });
    const latest = await f.send(f.owner.access_key, 'My latest note.', { thread_id: f.team.id });
    const context = await f.browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    t.after(() => context.close().catch(() => {}));
    const page = await context.newPage();
    trackRequests(page);
    await page.goto(f.base + '/#access_key=' + f.owner.access_key);
    await page.locator('#workspace').waitFor({ state: 'visible' });
    await waitForAppIdle(page);
    const receipt = (message) =>
      page.locator(`#messages button[data-receipt-message="${message.id}"]`);
    await receipt(latest).waitFor();
    assert.equal(
      await style(receipt(latest), 'opacity'),
      '1',
      'my latest message keeps its receipt',
    );
    for (const message of [other, earlier]) {
      assert.equal(await style(receipt(message), 'opacity'), '0');
      assert.equal(await style(receipt(message), 'pointerEvents'), 'none');
    }
    await row(page, other).locator('.message-text').tap();
    await page.waitForFunction(
      (id) =>
        getComputedStyle(document.querySelector(`#messages button[data-receipt-message="${id}"]`))
          .opacity === '1',
      other.id,
    );
    await receipt(other).tap();
    assert.equal(await receipt(other).getAttribute('aria-expanded'), 'true', 'and it opens');
    await page.keyboard.press('Escape');
    // A hidden receipt is still a Tab away, and shows while focused.
    await receipt(earlier).focus();
    await page.waitForFunction(
      (id) =>
        getComputedStyle(document.querySelector(`#messages button[data-receipt-message="${id}"]`))
          .opacity === '1',
      earlier.id,
    );
  },
);

test(
  'reduced motion turns chat animation off: arrivals, panels, the skeleton and transitions',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await recordAnimations(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const root = await f.send(f.muse.token.token, 'Open this thread', { thread_id: f.team.id });
    await f.start();
    await page.locator(`[data-action="open-topic"][data-id="${root.id}"]`).click();
    await page.locator('#topic-root .message').waitFor();
    const live = await f.send(f.grok.token.token, 'A live arrival', { thread_id: f.team.id });
    await row(page, live).waitFor();
    await page.locator('#close-topic').click();
    await page.locator('#main-message').fill('Typing');
    await waitForAppIdle(page);
    assert.deepEqual(await page.evaluate(() => window.recordedAnimations), []);
    assert.equal(await page.locator('body > [aria-hidden="true"][inert]').count(), 0);
    for (const [selector, property] of [
      ['.composer-surface', 'transitionDuration'],
      ['#main-send', 'transitionDuration'],
      ['.history-skeleton > .skeleton-message', 'animationName'],
    ])
      assert.match(
        await page
          .locator(selector)
          .first()
          .evaluate((element, property) => getComputedStyle(element)[property], property),
        /^(0s|none)$/,
        selector,
      );
  },
);

test(
  'a thread panel slides in and out, and a reaction you add pops',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await recordAnimations(page);
    const root = await f.send(f.muse.token.token, 'React to this', { thread_id: f.team.id });
    await f.start();
    await page.locator(`[data-action="open-topic"][data-id="${root.id}"]`).click();
    await page.locator('#topic-root .message').waitFor();
    const slides = () =>
      page.evaluate(() =>
        window.recordedAnimations.filter((item) =>
          item.frames.some((frame) => String(frame.transform).includes('translateX')),
        ),
      );
    const [slideIn] = await slides();
    assert.equal(slideIn.id, 'topic-panel');
    assert.equal(slideIn.options.duration, 200);
    // Read the page in the same task as the click: the stand-in only lives for 200ms.
    const closed = await page.evaluate(() => {
      /** @type {HTMLElement} */ (document.querySelector('#close-topic')).click();
      return {
        hidden: /** @type {HTMLElement} */ (document.querySelector('#topic-panel')).hidden,
        standIns: document.querySelectorAll('body > [aria-hidden="true"][inert]').length,
      };
    });
    assert.deepEqual(closed, { hidden: true, standIns: 1 }, 'the panel hides at once');
    assert.equal((await slides()).length, 2, 'a stand-in slides out');
    await page.waitForFunction(() => !document.querySelector('body > [aria-hidden="true"][inert]'));
    const message = row(page, root);
    await message.hover();
    await message.locator('[data-reaction-quick="👍"]').click();
    await message.locator('.reaction-pill[data-reaction-emoji="👍"]').waitFor();
    const pops = await page.evaluate(() =>
      window.recordedAnimations.filter((item) => item.className.includes('reaction-pill')),
    );
    assert.deepEqual(
      pops.map((item) => item.frames.map((frame) => frame.transform)),
      [['scale(1)', 'scale(1.12)', 'scale(1)']],
    );
    const response = await fetch(`${f.base}/api/v1/messages/${root.id}/reactions`, {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + f.grok.token.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ emoji: '👍' }),
    });
    assert.equal(response.status, 200);
    await page.waitForFunction(
      () =>
        document.querySelector('.reaction-pill[data-reaction-emoji="👍"] .reaction-count')
          ?.textContent === '2',
      undefined,
      { timeout: 15000 },
    );
    const ticks = await page.evaluate(() =>
      window.recordedAnimations.filter((item) => item.className.includes('reaction-count')),
    );
    assert.equal(ticks.length, 1, 'the count rolls once');
    assert.equal(ticks[0].frames[0].transform, 'translateY(5px)');
  },
);

test(
  'a conversation opened again shows its last rows at once while its transcript loads',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const teamMessage = await f.send(f.muse.token.token, 'Team context', { thread_id: f.team.id });
    const direct = await f.send(f.muse.token.token, 'A direct note', {
      to: [f.owner.principal.id],
    });
    await f.start();
    await row(page, teamMessage).waitFor();
    const pill = () =>
      page
        .locator('#messages .message-day-divider > span')
        .first()
        .evaluate((node) => getComputedStyle(node, '::after').content);
    assert.match(await pill(), /New/);
    await page.locator(`[data-action="thread"][data-id="${direct.thread_id}"]`).click();
    await row(page, direct).waitFor();
    await waitForAppIdle(page);
    const loading = await hold(page, (url) => url.pathname === '/api/v1/team');
    await page.locator('#team-link').click();
    await loading.reached;
    try {
      assert.equal(await row(page, teamMessage).isVisible(), true, 'the kept rows show at once');
      assert.doesNotMatch(await pill(), /New/, 'the cached day label dropped the old unread mark');
      assert.equal(await page.locator('#messages').evaluate((element) => element.inert), true);
      assert.equal(await page.locator('.history-skeleton').isHidden(), true, 'no placeholders');
      assert.equal(await page.locator('#history-status').innerText(), 'Loading messages…');
      assert.equal(await row(page, direct).count(), 0);
    } finally {
      loading.release();
    }
    await page.waitForFunction(() => !document.querySelector('#messages').inert);
    assert.equal(await page.locator('#history-status').innerText(), '');
    assert.equal(await row(page, teamMessage).count(), 1);
  },
);
