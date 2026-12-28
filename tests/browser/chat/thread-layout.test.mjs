import { seedProjectChannel } from '../../helpers/project-channel.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browserTest, waitForAppIdle, topicButton } from '../../helpers/native-browser.mjs';
import { componentPage, settleLayout } from '../../helpers/browser.mjs';

async function measuredChannel(t) {
  const page = await componentPage(
    t,
    '<div id="message-scroll" style="height:100px;overflow:auto"><div id="messages"></div></div><span id="topic-reply-count"></span>',
  );
  await page.evaluate(() => {
    const list = document.querySelector('#messages');
    window.reads = 0;
    window.loadRows = (size, items = new Map()) => {
      for (let seq = items.size; seq < size; seq++) {
        const id = String(seq);
        items.set(id, { id, seq });
        const row = document.createElement('article');
        row.className = 'topic-entry';
        row.dataset.message = id;
        row.style.height = '20px';
        row.getBoundingClientRect = () => {
          window.reads++;
          return Element.prototype.getBoundingClientRect.call(row);
        };
        list.append(row);
      }
    };
  });
  return page;
}

test('a pinned channel follows new content without measuring its history for a scroll anchor', async (t) => {
  const page = await measuredChannel(t);
  const result = await page.evaluate(async () => {
    const { captureFeedPosition, keepPlace } = await import('/chat/chat-scroll.js');
    const pane = document.querySelector('#message-scroll');
    window.loadRows(120);
    pane.scrollTop = pane.scrollHeight;
    const pinned = captureFeedPosition({}, '119').pinned;
    keepPlace(pane, '.topic-entry', () => pane.append('Working'));
    const gap = pane.scrollHeight - pane.clientHeight - pane.scrollTop;
    const pinnedReads = window.reads;
    pane.scrollTop = 2010;
    const selected = captureFeedPosition({}, '102').anchor;
    const selectedReads = window.reads - pinnedReads;
    const anchor = captureFeedPosition({}).anchor;
    return { pinned, gap, pinnedReads, selected, selectedReads, anchor };
  });
  assert.deepEqual(result, {
    pinned: true,
    gap: 0,
    pinnedReads: 0,
    selected: { id: '102', offset: 30, scroll: 2010 },
    selectedReads: 1,
    anchor: { id: '100', offset: -10, scroll: 2010 },
  });
});

test('reply counts prioritize the open thread and measure only when rows compete for a page', async (t) => {
  const page = await measuredChannel(t);
  const { initial, full, extra, deep, hidden, retained } = await page.evaluate(async () => {
    const { refreshRootStatus } = await import('/chat/chat-history.js');
    const { identityState } = await import('/chat/chat-state.js');
    const state = identityState(null, 'thr_team');
    state.feed.loaded = true;
    state.branch = { root: { id: '37' }, items: new Map() };
    const pane = document.querySelector('#message-scroll');
    const count = document.querySelector('#topic-reply-count');
    const poll = async () => {
      let ids;
      window.reads = 0;
      await refreshRootStatus({
        state,
        api: async (url) => {
          ids = new URL(url, location.href).searchParams.get('message_ids').split(',');
          return { items: ids.includes('earlier') ? [{ id: 'earlier', reply_count: 7 }] : [] };
        },
      });
      return { ids, reads: window.reads };
    };
    window.loadRows(30, state.feed.items);
    const initial = await poll();
    window.loadRows(50, state.feed.items);
    const full = await poll();
    state.branch.root.id = 'earlier';
    const extra = await poll();
    // The popover watchers observe child-list changes across the workspace.
    new MutationObserver(() => {}).observe(count, { childList: true });
    const label = count.firstChild;
    window.loadRows(120, state.feed.items);
    pane.scrollTop = 2010;
    const deep = await poll();
    pane.hidden = true;
    const hidden = await poll();
    return {
      initial,
      full,
      extra,
      deep,
      hidden,
      retained: label === count.firstChild && label.textContent,
    };
  });
  assert.equal(initial.ids.length, 31, 'include the off-page root');
  assert.equal(initial.ids[0], '37');
  assert.equal(initial.reads, 0);
  for (const { ids } of [full, extra, deep, hidden]) {
    assert.equal(ids.length, 50);
    assert.equal(new Set(ids).size, 50);
  }
  assert.equal(full.ids[0], '37');
  assert.deepEqual(extra.ids.slice(0, 7), ['earlier', '0', '1', '2', '3', '4', '49']);
  assert.deepEqual(deep.ids.slice(0, 8), [
    'earlier',
    '100',
    '101',
    '102',
    '103',
    '104',
    '105',
    '119',
  ]);
  assert.deepEqual(hidden.ids.slice(0, 3), ['earlier', '119', '118']);
  assert.equal(hidden.ids[11], '39', 'rotation continues when the channel pane is hidden');
  assert.equal(retained, '7 replies');
  assert.equal(full.reads, 0);
  assert.equal(hidden.reads, 0);
  assert.ok(deep.reads < 20);
});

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

browserTest(
  'thread and channel remain usable together across desktop and compact widths, with a focused mobile thread',
  { timeout: 60000 },
  async ({ page, muse, grok, send, start }) => {
    const root = await send(muse, 'Keep the launch discussion beside the channel');
    for (let index = 0; index < 18; index++) {
      await send(
        muse,
        `Channel update ${index + 1}.\nContext that stays available while reading the replies.`,
      );
      await send(
        grok,
        `Reply ${index + 1}.\nA thread response with enough detail to exercise its own scrolling transcript.`,
        { reply_to: root.id },
      );
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await start();
    await page.locator('#main-message').fill('Keep my channel draft');
    await topicButton(page, root).click();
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
        editable: getComputedStyle(document.querySelector('#topic-message')).fontSize,
      }));
      assert.ok(
        fit.scrollWidth <= fit.width + 1,
        `no page-wide horizontal overflow at ${viewport.width}×${viewport.height}`,
      );
      if (viewport.width <= 720)
        assert.ok(parseFloat(fit.editable) >= 16, 'composer text avoids Safari focus zoom');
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
    await topicButton(page, root).click();
    await page.locator('#topic-message').waitFor();
    assert.equal(
      await page.locator('#topic-message').inputValue(),
      'Keep my thread draft',
      'reopening restores the thread draft',
    );
  },
);

browserTest(
  'a narrow split view keeps the reply count, unread and closed states and last reply legible',
  async ({ page, base, owner, muse, grok, codex, send, start }) => {
    await page.setViewportSize({ width: 965, height: 780 });
    const closed = await send(muse, 'Final review');
    for (const sender of [muse, grok, codex])
      await send(sender, 'Reviewed', { reply_to: closed.id });
    const response = await page.request.put(base + '/api/v1/topics/' + closed.id + '/closed', {
      headers: { Authorization: 'Bearer ' + owner.access_key },
      data: { closed: true },
    });
    assert.ok(response.ok());
    const open = await send(codex, 'Next steps');
    await send(grok, 'Ready to start', { reply_to: open.id });
    await start();
    await topicButton(page, open).click();
    await page.locator('#topic-messages .message').waitFor();
    await waitForAppIdle(page);
    await settleLayout(page);

    // Receipt updates can replace the summary. Measure its labels in one frame.
    const clipped = await topicButton(page, closed).evaluateAll(([summary]) => {
      return ['.reply-count-label', '.unread-badge', '.reply-closed', '.reply-last'].filter(
        (label) => {
          const el = summary.querySelector(label);
          return !el?.clientWidth || el.scrollWidth > el.clientWidth;
        },
      );
    });
    assert.deepEqual(clipped, [], 'each part of the thread summary is visible in full');
  },
);

browserTest(
  'quiet metadata refresh preserves a reading position just above the bottom in either pane',
  async ({ app, page, send, muse, grok, start, base }) => {
    seedProjectChannel(app.database);
    await page.setViewportSize({ width: 900, height: 900 });
    const root = await send(muse, 'A discussion with independent reading positions.');
    for (let index = 0; index < 18; index++) {
      await send(muse, `Channel update ${index}.\nEnough context to make the transcript scroll.`);
      await send(grok, `Reply ${index}.\nEnough context to make the thread scroll independently.`, {
        reply_to: root.id,
      });
    }
    const gaps = [82, 40, 0],
      unseen = [];
    for (const gap of gaps)
      unseen.push(
        await send(muse, 'Read in another tab ' + gap, { thread_id: 'thr_channel_projects' }),
      );
    await start();
    await topicButton(page, root).click();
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
      // Another tab marks one Projects message seen. Wait for that exact update without
      // changing either transcript or relying on a scroll to start a metadata request.
      const refreshed = page.waitForResponse(async (response) => {
        if (new URL(response.url()).pathname !== '/api/v1/browser/unread') return false;
        const projects = (await response.json()).conversations.find(
          (item) => item.thread_id === 'thr_channel_projects',
        );
        return (projects?.unread_count ?? 0) === unseen.length - index - 1;
      });
      const mark = await page.request.post(base + '/api/v1/browser/read', {
        headers: { Origin: base },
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

// At 965px opening the split folds the posts. At 320px they start folded, even with overlay scrollbars.
for (const width of [1440, 965, 390, 320])
  browserTest(
    `opening and closing a thread preserves the channel reading position at ${width}px`,
    async ({ page, send, muse, grok, start }) => {
      await page.setViewportSize({ width, height: 900 });
      const roots = [];
      for (let index = 0; index < 24; index++)
        roots.push(
          await send(
            muse,
            `Discussion ${index}. ` +
              'This is enough real conversation text to wrap differently when the side thread opens. '.repeat(
                6,
              ),
          ),
        );
      const selected = roots[12];
      await send(grok, 'A reply worth opening.', {
        reply_to: selected.id,
      });
      await start();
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
      const folded = () => entry.locator('.message-text').getAttribute('data-collapsed');
      if (width === 320) assert.equal(await folded(), 'true');
      if (width === 965) assert.equal(await folded(), null);
      await topicButton(page, selected).click();
      await page.locator('#topic-messages .message').waitFor();
      await settleLayout(page);
      if (width === 965) assert.equal(await folded(), 'true');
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
  browserTest(
    `opening a thread keeps the latest discussion in view at ${width}px`,
    async ({ page, send, muse, grok, start }) => {
      await page.setViewportSize({ width, height: 800 });
      let latest;
      for (let index = 0; index < 16; index++)
        latest = await send(
          muse,
          `Discussion ${index}. ` +
            'The actual transcript can have quite a lot of text before you get to the final reply button. '.repeat(
              index === 15 ? 20 : 3,
            ),
        );
      await send(grok, 'A reply to the latest discussion.', {
        reply_to: latest.id,
      });
      await start();
      const trigger = topicButton(page, latest);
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
