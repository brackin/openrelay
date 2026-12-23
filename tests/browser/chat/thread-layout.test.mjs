import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture as fixture, waitForAppIdle } from '../../helpers/native-browser.mjs';

async function settleLayout(page) {
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}

async function assertAccessibleComposer(page, prefix, viewport) {
  for (const suffix of ['message', 'send']) {
    const control = page.locator(`#${prefix}-${suffix}`);
    assert.equal(
      await control.isVisible(),
      true,
      `${prefix} ${suffix} is visible at ${viewport.width}px`,
    );
    const box = await control.boundingBox();
    assert.ok(
      box.x >= -1 &&
        box.y >= -1 &&
        box.x + box.width <= viewport.width + 1 &&
        box.y + box.height <= viewport.height + 1,
      `${prefix} ${suffix} stays inside ${viewport.width}×${viewport.height}`,
    );
  }
  await page.locator(`#${prefix}-message`).click();
  assert.equal(await page.evaluate(() => document.activeElement?.id), `${prefix}-message`);
}

async function senderAvatarOffset(row) {
  return row.evaluate((element) => {
    const avatar = element.querySelector(':scope > .person-avatar').getBoundingClientRect();
    const sender = element.querySelector('.message-meta > strong').getBoundingClientRect();
    return sender.top - avatar.top;
  });
}

async function assertIndependentScroll(page) {
  await page.locator('#message-scroll').evaluate((element) => {
    element.scrollTop = 0;
  });
  await page.locator('#topic-scroll').evaluate((element) => {
    element.scrollTop = 0;
  });
  await page.locator('#message-scroll').hover();
  await page.mouse.wheel(0, 320);
  await page.waitForFunction(() => document.querySelector('#message-scroll').scrollTop >= 320);
  assert.equal(
    await page.locator('#topic-scroll').evaluate((element) => element.scrollTop),
    0,
    'channel scrolling does not move the thread',
  );
  const channelPosition = await page
    .locator('#message-scroll')
    .evaluate((element) => element.scrollTop);
  await page.locator('#topic-scroll').hover();
  await page.mouse.wheel(0, 240);
  await page.waitForFunction(() => document.querySelector('#topic-scroll').scrollTop >= 240);
  assert.equal(
    await page.locator('#message-scroll').evaluate((element) => element.scrollTop),
    channelPosition,
    'thread scrolling does not move the channel',
  );
}

test(
  'thread and channel remain usable together across desktop and compact widths, with a focused mobile thread',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t),
      { page, muse, grok, team } = f;
    const root = await f.send(muse.token.token, 'Keep the launch discussion beside the channel', {
      thread_id: team.id,
    });
    for (let index = 0; index < 18; index++) {
      await f.send(
        muse.token.token,
        `Channel update ${index + 1}.\nContext that stays available while reading the replies.`,
        { thread_id: team.id },
      );
      await f.send(
        grok.token.token,
        `Reply ${index + 1}.\nA thread response with enough detail to exercise its own scrolling transcript.`,
        { thread_id: team.id, reply_to: root.id },
      );
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await f.start();
    await page.locator('#main-message').fill('Keep my channel draft');
    const channelAuthor = page.locator('#messages .message:not(.is-continuation)').first();
    let channelAuthorOffset = await senderAvatarOffset(channelAuthor);
    await page.locator(`[data-action="open-topic"][data-id="${root.id}"]`).click();
    await page.locator('#topic-messages .message').last().waitFor();
    await page.locator('#topic-message').fill('Keep my thread draft');

    for (const viewport of [1440, 1024, 980, 950, 900, 890, 800, 799, 669, 466, 390, 382, 320]
      .map((width) => ({ width, height: width === 466 ? 678 : width === 382 ? 600 : 900 }))
      .concat([
        { width: 900, height: 420 },
        { width: 799, height: 390 },
        { width: 950, height: 580 },
      ])) {
      await page.setViewportSize(viewport);
      await settleLayout(page);
      const sideBySide = viewport.width >= 800;
      assert.equal(
        await page.locator('#conversation').isVisible(),
        sideBySide,
        `channel visibility at ${viewport.width}px`,
      );
      assert.equal(
        await page.locator('#topic-panel').isVisible(),
        true,
        `thread visibility at ${viewport.width}px`,
      );
      assert.equal(
        await page.locator('#sidebar').isVisible(),
        viewport.width > 960,
        `navigation rail at ${viewport.width}px`,
      );
      assert.equal(await page.locator('#main-message').inputValue(), 'Keep my channel draft');
      assert.equal(await page.locator('#topic-message').inputValue(), 'Keep my thread draft');
      const fit = await page.evaluate(() => ({
        width: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
        chat: getComputedStyle(
          document.querySelector('#topic-messages .message-text') ||
            document.querySelector('#messages .message-text'),
        ).fontSize,
        editable: getComputedStyle(document.querySelector('#topic-message')).fontSize,
      }));
      assert.ok(
        fit.scrollWidth <= fit.width + 1,
        `no page-wide horizontal overflow at ${viewport.width}×${viewport.height}`,
      );
      if (viewport.width <= 720)
        assert.equal(fit.chat, '15px', 'mobile chat type stays at the planned reading size');
      // A desktop composer uses the 14px chat size; phones and touch screens use 16px.
      if (viewport.width <= 720)
        assert.ok(parseFloat(fit.editable) >= 16, 'composer text avoids Safari focus zoom');
      else assert.equal(fit.editable, '14px', 'desktop composer text matches the chat size');
      await assertAccessibleComposer(page, 'topic', viewport);
      if (sideBySide) {
        await assertAccessibleComposer(page, 'main', viewport);
        const channel = await page.locator('#conversation').boundingBox(),
          thread = await page.locator('#topic-panel').boundingBox();
        assert.ok(
          channel.width >= 300 && thread.width >= 300,
          `both transcripts retain usable width at ${viewport.width}px`,
        );
        assert.ok(
          channel.x + channel.width <= thread.x + 1,
          'the thread occupies a separate pane to the right',
        );
        assert.ok(Math.abs(channel.y - thread.y) <= 1, 'both panes begin on the same row');
        await assertIndependentScroll(page);
        channelAuthorOffset = await senderAvatarOffset(channelAuthor);
      }
      // The focused mobile thread keeps the same author alignment as the visible channel.
      for (const selector of [
        '#topic-root > .message',
        '#topic-messages > .message:not(.is-continuation)',
      ]) {
        const row = page.locator(selector).first();
        const offset = await senderAvatarOffset(row);
        assert.ok(
          Math.abs(offset - channelAuthorOffset) <= 2,
          `${selector} sender aligns with its avatar like the channel at ${viewport.width}px: ${offset}px versus ${channelAuthorOffset}px`,
        );
      }
      const typography = await page
        .locator(
          '#messages .message-text, #topic-root .message-text, #topic-messages .message-text',
        )
        .evaluateAll((elements) =>
          elements.map((element) => {
            const style = getComputedStyle(element);
            return {
              size: style.fontSize,
              line: style.lineHeight,
              family: style.fontFamily,
              weight: style.fontWeight,
            };
          }),
        );
      assert.ok(typography.length > 2);
      for (const style of typography) {
        assert.equal(
          style.size,
          viewport.width <= 720 ? '15px' : '14px',
          `message body size at ${viewport.width}px`,
        );
        assert.deepEqual(
          style,
          typography[0],
          'channel, original message, and replies use the same body typography',
        );
      }
      const overflow = await page.evaluate(() => ({
        horizontal: document.documentElement.scrollWidth - innerWidth,
        vertical: document.documentElement.scrollHeight - innerHeight,
      }));
      assert.ok(
        overflow.horizontal <= 1 && overflow.vertical <= 1,
        `the document does not scroll beyond the app at ${viewport.width}×${viewport.height}`,
      );
      assert.ok(
        (await page.locator('#topic-scroll').boundingBox()).height >= 70,
        'the thread retains a useful scroll area in short windows',
      );
    }

    await page.setViewportSize({ width: 900, height: 760 });
    await settleLayout(page);
    await page.locator('#open-nav').click();
    assert.equal(await page.locator('#sidebar').isVisible(), true);
    assert.equal(await page.locator('#open-nav').getAttribute('aria-expanded'), 'true');
    await page.locator('#close-nav').click();
    assert.equal(await page.locator('#sidebar').isVisible(), false);
    assert.equal(await page.locator('#conversation').isVisible(), true);
    assert.equal(await page.locator('#topic-panel').isVisible(), true);
    assert.equal(await page.locator('#topic-message').inputValue(), 'Keep my thread draft');

    await page.setViewportSize({ width: 390, height: 844 });
    await settleLayout(page);
    await page.locator('#close-topic').click();
    assert.equal(await page.locator('#topic-panel').isHidden(), true);
    assert.equal(await page.locator('#conversation').isVisible(), true);
    assert.deepEqual(
      await page.evaluate(() => ({
        action: document.activeElement?.dataset.action,
        id: document.activeElement?.dataset.id,
      })),
      { action: 'open-topic', id: root.id },
      'closing returns keyboard focus to the original discussion',
    );
    assert.equal(await page.locator('#main-message').inputValue(), 'Keep my channel draft');
    await page.locator('#open-nav').click();
    assert.equal(
      await page.locator('#sidebar').isVisible(),
      true,
      'mobile channel navigation remains accessible after closing the thread',
    );
    await page.locator('#close-nav').click();
    await page.locator(`[data-action="open-topic"][data-id="${root.id}"]`).click();
    await page.locator('#topic-message').waitFor();
    assert.equal(
      await page.locator('#topic-message').inputValue(),
      'Keep my thread draft',
      'reopening restores the thread draft',
    );
  },
);

test(
  'quiet metadata refresh preserves a reading position just above the bottom in either pane',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await page.setViewportSize({ width: 900, height: 900 });
    const root = await f.send(
      f.muse.token.token,
      'A discussion with independent reading positions.',
      { thread_id: f.team.id },
    );
    for (let index = 0; index < 18; index++) {
      await f.send(
        f.muse.token.token,
        `Channel update ${index}.\nEnough context to make the transcript scroll.`,
        { thread_id: f.team.id },
      );
      await f.send(
        f.grok.token.token,
        `Reply ${index}.\nEnough context to make the thread scroll independently.`,
        { thread_id: f.team.id, reply_to: root.id },
      );
    }
    const gaps = [82, 40, 0],
      unseen = [];
    for (const gap of gaps)
      unseen.push(
        await f.send(f.muse.token.token, 'Read in another tab ' + gap, { thread_id: 'thr_random' }),
      );
    await f.start();
    await page.locator(`[data-action="open-topic"][data-id="${root.id}"]`).click();
    await page.locator('#topic-messages .message').last().waitFor();
    await waitForAppIdle(page);
    for (const [index, gap] of gaps.entries()) {
      const before = await page.locator('#message-scroll,#topic-scroll').evaluateAll(
        (panes, gap) =>
          panes.map((pane) => {
            const maximum = pane.scrollHeight - pane.clientHeight;
            pane.scrollTop = maximum - gap;
            return { id: pane.id, top: pane.scrollTop, maximum };
          }),
        gap,
      );
      assert.ok(
        before.every((pane) => pane.maximum > 100),
        'both panes have enough scrolling space',
      );
      // Another tab marks one Random message seen. Wait for that exact update without
      // changing either transcript or relying on a scroll to start a metadata request.
      const refreshed = page.waitForResponse(async (response) => {
        if (new URL(response.url()).pathname !== '/api/v1/browser/unread') return false;
        const random = (await response.json()).conversations.find(
          (item) => item.thread_id === 'thr_random',
        );
        return (random?.unread_count ?? 0) === unseen.length - index - 1;
      });
      const mark = await page.request.post(f.base + '/api/v1/browser/read', {
        headers: { Origin: f.base },
        data: { message_ids: [unseen[index].id] },
      });
      assert.equal(mark.status(), 200);
      await refreshed;
      await waitForAppIdle(page);
      for (const pane of before)
        assert.equal(
          await page.locator('#' + pane.id).evaluate((element) => element.scrollTop),
          pane.top,
          `${pane.id} stays ${gap}px above the bottom when unchanged metadata arrives`,
        );
    }
  },
);

for (const width of [1440, 390])
  test(
    `opening and closing a thread preserves the channel reading position at ${width}px`,
    { timeout: 45000 },
    async (t) => {
      const f = await fixture(t),
        { page } = f;
      await page.setViewportSize({ width, height: 900 });
      const roots = [];
      for (let index = 0; index < 24; index++)
        roots.push(
          await f.send(
            f.muse.token.token,
            `Discussion ${index}. ` +
              'This is enough real conversation text to wrap differently when the side thread opens. '.repeat(
                6,
              ),
            { thread_id: f.team.id },
          ),
        );
      const selected = roots[12];
      await f.send(f.grok.token.token, 'A reply worth opening.', {
        thread_id: f.team.id,
        reply_to: selected.id,
      });
      await f.start();
      const entry = page.locator(`.topic-entry[data-message="${selected.id}"]`);
      await entry.evaluate((element) => {
        const pane = document.querySelector('#message-scroll');
        pane.scrollTop +=
          element.getBoundingClientRect().top - pane.getBoundingClientRect().top - 20;
      });
      await settleLayout(page);
      const position = () =>
        entry.evaluate(
          (element) =>
            element.getBoundingClientRect().top -
            document.querySelector('#message-scroll').getBoundingClientRect().top,
        );
      const before = await position();
      await page.locator(`[data-action="open-topic"][data-id="${selected.id}"]`).click();
      await page.locator('#topic-messages .message').waitFor();
      await settleLayout(page);
      if (width >= 800)
        assert.ok(
          Math.abs((await position()) - before) <= 2,
          `Opening moved channel context from ${before} to ${await position()}`,
        );
      await page.locator('#close-topic').click();
      await settleLayout(page);
      assert.ok(
        Math.abs((await position()) - before) <= 2,
        `Closing moved channel context from ${before} to ${await position()}`,
      );
      assert.equal(await page.evaluate(() => window.scrollY), 0);
    },
  );

for (const width of [1024, 800])
  test(
    `opening a thread keeps the latest discussion in view at ${width}px`,
    { timeout: 45000 },
    async (t) => {
      const f = await fixture(t),
        { page } = f;
      await page.setViewportSize({ width, height: 800 });
      let latest;
      for (let index = 0; index < 16; index++)
        latest = await f.send(
          f.muse.token.token,
          `Discussion ${index}. ` +
            'The actual transcript can have quite a lot of text before you get to the final reply button. '.repeat(
              index === 15 ? 20 : 3,
            ),
          { thread_id: f.team.id },
        );
      await f.send(f.grok.token.token, 'A reply to the latest discussion.', {
        thread_id: f.team.id,
        reply_to: latest.id,
      });
      await f.start();
      const trigger = page.locator(`[data-action="open-topic"][data-id="${latest.id}"]`);
      await trigger.scrollIntoViewIfNeeded();
      await settleLayout(page);
      const distanceFromBottom = () =>
        page
          .locator('#message-scroll')
          .evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight);
      assert.ok((await distanceFromBottom()) <= 2, 'the channel starts at the latest discussion');

      await trigger.click();
      await page.locator('#topic-messages .message').waitFor();
      await settleLayout(page);
      assert.ok(
        (await distanceFromBottom()) <= 2,
        'opening the narrower side thread preserves the bottom of the channel',
      );
      // Read the current chip and pane together. A receipt/unread update can replace
      // the chip between Playwright resolving its handle and measuring that handle.
      const { pane, button } = await page.evaluate((id) => {
        const scroll = document.querySelector('#message-scroll');
        const chip = [...scroll.querySelectorAll('[data-action="open-topic"]')].find(
          (element) => element.dataset.id === id,
        );
        return {
          pane: scroll.getBoundingClientRect().toJSON(),
          button: chip?.getClientRects().length ? chip.getBoundingClientRect().toJSON() : null,
        };
      }, latest.id);
      assert.ok(button, 'the selected reply chip is rendered');
      assert.ok(
        button.y >= pane.y && button.y + button.height <= pane.y + pane.height + 1,
        'the selected reply chip remains in the visible channel',
      );

      await page.locator('#close-topic').click();
      await settleLayout(page);
      assert.ok(
        (await distanceFromBottom()) <= 2,
        'closing the thread preserves the latest channel position',
      );
    },
  );
