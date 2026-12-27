import assert from 'node:assert/strict';
import { browserTest, topicButton } from '../../helpers/native-browser.mjs';

const box = (locator) =>
  locator.evaluate((element) => {
    const { top, bottom, left, right, width, height } = element.getBoundingClientRect();
    return { top, bottom, left, right, width, height };
  });
const inside = (inner, outer) =>
  inner.left >= outer.left - 0.5 &&
  inner.right <= outer.right + 0.5 &&
  inner.top >= outer.top - 0.5 &&
  inner.bottom <= outer.bottom + 0.5;

browserTest(
  'messages rest on the composer in a centred column that still scrolls with many messages',
  { timeout: 60000 },
  async ({ page, muse, send, start }) => {
    const first = await send(muse, 'The first message of the day');
    await start();
    const scroller = page.locator('#message-scroll'),
      column = page.locator('#message-scroll > .message-column'),
      card = page.locator('#main-composer .composer-surface');
    const layout = async () => ({
      scroller: await box(scroller),
      column: await box(column),
      card: await box(card),
      last: await box(page.locator('#messages .topic-entry').last()),
    });
    const few = await layout();
    assert.ok(few.column.width <= 720.5, 'the column is at most 720px: ' + few.column.width);
    assert.ok(
      Math.abs(few.column.left + few.column.width / 2 - (few.card.left + few.card.width / 2)) <=
        1 && Math.abs(few.column.width - few.card.width) <= 1,
      'the column lines up with the composer card: ' + JSON.stringify(few),
    );
    assert.ok(
      few.scroller.bottom - few.last.bottom <= 24,
      'a short conversation sits at the bottom, on the composer: ' + JSON.stringify(few),
    );
    assert.ok(few.last.top > few.scroller.top + few.scroller.height / 2);
    for (let index = 0; index < 40; index++)
      await send(muse, `Status line ${index + 1} of the long afternoon`);
    await page
      .locator('#messages .message-text', { hasText: 'Status line 40 of the long afternoon' })
      .waitFor();
    const metrics = () =>
      scroller.evaluate((element) => ({
        top: element.scrollTop,
        max: element.scrollHeight - element.clientHeight,
      }));
    await page.waitForFunction(() => {
      const element = document.querySelector('#message-scroll');
      return element.scrollHeight - element.clientHeight - element.scrollTop < 2;
    });
    const pinned = await metrics();
    assert.ok(pinned.max > 400, 'a long conversation overflows its pane: ' + pinned.max);
    // The column's auto top margin collapses once it overflows, so the oldest rows stay reachable.
    await scroller.evaluate((element) => element.scrollTo({ top: 0, behavior: 'instant' }));
    const top = await layout(),
      oldest = await box(page.locator(`#messages .message[data-message="${first.id}"]`));
    assert.ok(
      top.column.top >= top.scroller.top - 0.5,
      'nothing is cut off above the first row: ' + JSON.stringify(top),
    );
    assert.ok(
      oldest.top >= top.scroller.top && oldest.bottom <= top.scroller.bottom,
      'the oldest message is on screen at the top: ' + JSON.stringify({ oldest, top }),
    );
    const long = await layout();
    assert.ok(Math.abs(long.column.width - long.card.width) <= 1);
  },
);

browserTest(
  'a direct message row is one line, its dot alone showing activity, with the full "Last active" text for assistive tech',
  async ({ page, owner, muse, send, start }, t) => {
    const direct = await send(owner, 'Hello Muse', { to: [muse.principal.id] });
    await send(muse, 'Observed activity');
    await page.addInitScript(() => {
      const current = Date.now.bind(Date);
      window.clockOffset = 0;
      Date.now = () => current() + window.clockOffset;
    });
    await start();
    const rowSelector = `[data-action="thread"][data-id="${direct.thread_id}"]`;
    const row = page.locator(rowSelector);
    const dot = row.locator('.presence-dot');
    await dot.and(page.locator('.is-active')).waitFor();
    assert.equal(await row.locator('.thread-activity').innerText(), 'Active now');
    assert.equal(await row.locator('.thread-when').isHidden(), true, 'no "Active" beside the dot');
    assert.equal(await row.locator('.thread-when').getAttribute('aria-hidden'), 'true');
    assert.equal(await row.getAttribute('title'), 'Hello Muse', "the preview is the row's tooltip");
    // The cached activity ages while the next lookup is held.
    const { promise: held, resolve: release } = Promise.withResolvers();
    t.after(() => release());
    await page.route('**/api/v1/agents/presence', async (route) => {
      await held;
      await route.abort();
    });
    await page.evaluate(() => {
      window.clockOffset = 150000;
      window.dispatchEvent(new Event('focus'));
    });
    await dot.and(page.locator('.is-inactive')).waitFor();
    assert.equal(await row.locator('.thread-activity').textContent(), 'Last active 2m ago');
    assert.equal(await row.locator('.thread-when').isHidden(), true, 'nor a time');
    assert.equal(
      await page.getByRole('button', { name: /Muse Last active 2m ago$/ }).count(),
      1,
      'the row is named by its name and full activity',
    );
    // Focus can replace the row between locator resolution and measurement.
    // Look it up and read all three boxes in the same browser task.
    const [height, teamHeight, labelWidth] = await page.evaluate((selector) => {
      const item = document.querySelector(selector);
      return [
        item.getBoundingClientRect().height,
        document.querySelector('#team-link').getBoundingClientRect().height,
        item.querySelector('.thread-activity').getBoundingClientRect().width,
      ];
    }, rowSelector);
    assert.ok(height > 0, 'the DM row is visible');
    assert.equal(height, teamHeight);
    assert.ok(labelWidth <= 1, 'the full activity text is visually hidden');
  },
);

browserTest(
  'the desktop floating action bar is reachable by keyboard, Reply included, and shows while focused',
  async ({ page, muse, send, start }) => {
    const message = await send(muse, 'A message to act on');
    await start();
    const entry = page.locator(`#messages .topic-entry[data-message="${message.id}"]`),
      bar = entry.locator('.reaction-tools'),
      reply = topicButton(entry, message);
    await page.mouse.move(0, 0);
    assert.equal(await bar.evaluate((element) => getComputedStyle(element).opacity), '0');
    await page.locator('#main-message').focus();
    for (let step = 0; step < 20; step++) {
      if (await reply.evaluate((element) => element === document.activeElement)) break;
      await page.keyboard.press('Shift+Tab');
    }
    assert.equal(
      await reply.evaluate((element) => element === document.activeElement),
      true,
      'Shift+Tab from the composer reaches Reply',
    );
    assert.equal(await reply.getAttribute('aria-label'), null);
    assert.equal(await reply.locator('.reply-icon').isVisible(), true, 'Reply shows as an icon');
    assert.equal(
      await reply
        .locator('.reply-count-label')
        .evaluate((element) => element.getBoundingClientRect().width),
      1,
      'its label is visually hidden',
    );
    assert.equal(await page.getByRole('button', { name: 'Reply', exact: true }).count(), 1);
    await bar.evaluate((element) =>
      Promise.all(element.getAnimations().map((animation) => animation.finished)),
    );
    await page.waitForFunction(
      (id) =>
        getComputedStyle(
          document.querySelector(`#messages .topic-entry[data-message="${id}"] .reaction-tools`),
        ).opacity === '1',
      message.id,
    );
    const barBox = await box(bar);
    assert.ok(inside(await box(reply), barBox), 'Reply sits at the end of the bar');
    const names = [];
    for (let step = 0; step < 5; step++) {
      await page.keyboard.press('Shift+Tab');
      const focused = await page.evaluate(() => {
        const element = document.activeElement;
        const { top, bottom, left, right } = element.getBoundingClientRect();
        return {
          name: element.getAttribute('aria-label'),
          inBar: Boolean(element.closest('.reaction-tools')),
          rect: { top, bottom, left, right },
        };
      });
      assert.ok(focused.inBar, 'every action is in the bar: ' + focused.name);
      assert.ok(inside(focused.rect, barBox), focused.name + ' is inside the bar');
      names.push(focused.name);
      assert.equal(await bar.evaluate((element) => getComputedStyle(element).opacity), '1');
    }
    assert.deepEqual(names.slice(0, 2), ['Create task from message', 'Add a reaction']);
    assert.ok(
      names.slice(2).every((name) => name.startsWith('React with ')),
      names.join(', '),
    );
    for (let step = 0; step < 5; step++) await page.keyboard.press('Tab');
    assert.equal(await reply.evaluate((element) => element === document.activeElement), true);
    await page.keyboard.press('Enter');
    await page.locator('#topic-panel').waitFor({ state: 'visible' });
  },
);

browserTest(
  'the members control shows an avatar stack and count named "4 members", and a phone shows them as a subtitle',
  async ({ page, send, muse, start }) => {
    await send(muse, 'Hello');
    await start();
    const people = page.locator('#thread-people');
    assert.equal(await people.isVisible(), true);
    assert.equal(await people.locator('#thread-avatars .person-avatar').count(), 4);
    assert.equal(await page.locator('#thread-avatars').getAttribute('aria-hidden'), 'true');
    assert.equal(await page.locator('#thread-member-count').innerText(), '4');
    assert.equal(
      await page.locator('#thread-member-count').getAttribute('aria-label'),
      '4 members',
    );
    assert.equal(await people.getAttribute('title'), 'Owner, Muse, Grok Bot, Codex');
    assert.equal(
      await page.getByRole('group', { name: '4 members', exact: true }).count(),
      1,
      'the members control is announced as "4 members"',
    );
    assert.match(
      await page.locator('#thread-members').textContent(),
      /^Owner · Muse · Grok Bot · Codex$/,
      'the names stay available to assistive tech',
    );
    assert.equal(await page.locator('#thread-members').isVisible(), true);
    assert.equal(
      await page
        .locator('#thread-members')
        .evaluate((element) => element.getBoundingClientRect().width),
      1,
      'the line of names is visually hidden',
    );
    assert.equal(await page.locator('#thread-summary').isVisible(), false);
    assert.equal(await page.locator('#main-message').getAttribute('placeholder'), 'Message #Team');
    assert.equal(await page.getByRole('textbox', { name: 'Message Team' }).count(), 1);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await people.isVisible(), false);
    assert.equal(await page.locator('#thread-kind').isVisible(), false);
    const summary = page.locator('#thread-summary');
    assert.equal(await summary.innerText(), '4 members · Shared channel');
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 720 });
      const heading = await page.locator('#thread-title').boundingBox();
      assert.ok(
        Math.abs(heading.x + heading.width / 2 - width / 2) <= 1,
        'center the channel name without a count',
      );
      assert.ok(
        await summary.evaluate((node) => node.scrollWidth <= node.clientWidth),
        'the member summary fits',
      );
    }
  },
);
