import { seedProjectChannel } from '../../helpers/project-channel.mjs';
import assert from 'node:assert/strict';
import { unread, waitForUnread } from '../../helpers/chat-browser.mjs';
import { browserTest, holdRequest } from '../../helpers/native-browser.mjs';

browserTest(
  'Jump to unread marks a thread and slow DM seen only after loading, even without document focus',
  { timeout: 60000 },
  async (f) => {
    const { page, owner, muse, team } = f;
    await page.addInitScript(() =>
      Object.defineProperty(document, 'hasFocus', { value: () => false, configurable: true }),
    );
    const root = await f.send(muse, 'Team update to catch up on');
    const reply = await f.send(muse, 'A reply that is still hidden', {
      reply_to: root.id,
    });
    const direct = await f.send(muse, 'A direct message in another conversation', {
      to: [owner.principal.id],
    });
    await f.start();
    const pending = await waitForUnread(
      f,
      (items) => items.find((item) => item.thread_id === team.id)?.unread_count === 1,
      'opening Team marks its shown root seen',
    );
    assert.equal(
      pending.find((item) => item.thread_id === direct.thread_id).unread_count,
      1,
      'other conversations stay unread',
    );
    await page.locator(`[data-action="open-topic"][data-id="${root.id}"] .unread-badge`).waitFor();
    await page.locator('#inbox-link').click();
    await page.locator('#missed-messages').click();
    await page.locator(`#topic-messages [data-message="${reply.id}"]`).waitFor();
    await waitForUnread(
      f,
      (items) => !items.some((item) => item.thread_id === team.id),
      'opening the thread marks its reply seen',
    );
    await page.waitForFunction(() => !document.querySelector('#team-link .conversation-unread'));
    // Hold the DM's flat history after the conversation metadata has arrived.
    const history = await holdRequest(
      page,
      (url) =>
        url.pathname === '/api/v1/threads/' + direct.thread_id &&
        url.searchParams.get('order') === 'desc',
      { afterFetch: true },
    );
    const message = page.locator(`#messages .message[data-message="${direct.id}"]`);
    try {
      await page.locator('#inbox-link').click();
      await page.locator('#missed-messages').click();
      await history.requested;
      assert.equal(await message.count(), 0);
      assert.equal((await unread(f))[0].unread_count, 1, 'nothing is seen before it loads');
    } finally {
      history.release();
    }
    await message.waitFor();
    await waitForUnread(
      f,
      (items) => !items.length,
      'opening the direct conversation marks it seen',
    );
    await page.locator('#missed-messages[hidden]').waitFor({ state: 'attached' });
    assert.equal(
      (await f.status(root)).readers.length,
      0,
      'human reading must not manufacture agent receipts',
    );
  },
);

browserTest(
  'JSON messages of kind page are shown, marked seen and reachable by Jump to unread',
  { timeout: 60000 },
  async (f) => {
    const { page, owner, muse, team } = f;
    const report = await f.send(muse, { kind: 'page', title: 'Build report' }, { type: 'json' });
    // A card from the removed Wiki, still in an old conversation's history.
    const card = await f.send(
      muse,
      { kind: 'page', page_id: 'pag_retired_fixture' },
      { to: [owner.principal.id], type: 'json' },
    );
    await f.start();
    await waitForUnread(
      f,
      (items) => !items.some((item) => item.thread_id === team.id),
      'the page message in Team is shown and seen',
    );
    assert.match(
      await page.locator(`#messages .message[data-message="${report.id}"]`).innerText(),
      /Build report/,
    );
    await page.locator('#inbox-link').click();
    await page.locator('#missed-messages').click();
    const json = page.locator(`#messages .message[data-message="${card.id}"] pre`);
    assert.deepEqual(JSON.parse(await json.textContent()), card.content);
    await waitForUnread(f, (items) => !items.length, 'Jump to unread reaches the old Wiki card');
    await page.locator('#missed-messages[hidden]').waitFor({ state: 'attached' });
    assert.equal(await page.locator('#workspace-error').isVisible(), false);
  },
);

browserTest(
  'mobile Jump to unread reveals the start of a long message before positioning the hidden pane',
  { timeout: 60000 },
  async (f) => {
    seedProjectChannel(f.app.database);
    const { page, owner, muse } = f;
    const first = await f.send(
      muse,
      'Opening line of a long update.\n' + 'Detailed context for the update.\n'.repeat(80),
      { thread_id: 'thr_channel_projects' },
    );
    for (let i = 0; i < 12; i++)
      await f.send(owner, 'Later context ' + i, { thread_id: 'thr_channel_projects' });
    await page.setViewportSize({ width: 390, height: 620 });
    // Deliver the newly visible pane's resize after the jump, even on a fast renderer.
    await page.addInitScript(() => {
      window.ResizeObserver = class extends ResizeObserver {
        constructor(callback) {
          super((entries, observer) => {
            const pane = entries.find((entry) => entry.target.id === 'message-scroll');
            if (window.holdResize && pane?.target.clientHeight)
              window.releaseResize = () => {
                window.holdResize = false;
                callback(entries, observer);
              };
            else callback(entries, observer);
          });
        }
      };
    });
    await f.start();
    assert.equal((await unread(f))[0].first_unread_message_id, first.id);
    await page.locator('#open-nav').click();
    await page.evaluate(() => {
      window.holdResize = true;
    });
    await page.locator('#inbox-link').click();
    await page.locator('#missed-messages').click();
    const target = page.locator(`#messages .message[data-message="${first.id}"]:focus`);
    await target.waitFor({ state: 'attached' });
    await page.waitForFunction(() => !!window.releaseResize);
    await page.evaluate(() => window.releaseResize());
    const geometry = await target.evaluate((row) => {
      const pane = document.querySelector('#message-scroll').getBoundingClientRect();
      const message = row.getBoundingClientRect();
      return {
        offset: message.top - pane.top,
        bodyScroll: scrollY,
        navOpen: document.querySelector('#workspace').classList.contains('nav-open'),
      };
    });
    assert.equal(geometry.navOpen, false);
    assert.equal(geometry.bodyScroll, 0);
    assert.ok(
      geometry.offset >= 0 && geometry.offset < 40,
      'jump shows the message beginning: ' + JSON.stringify(geometry),
    );
    await waitForUnread(f, (items) => !items.length, 'the revealed body clears its unread dot');
  },
);
