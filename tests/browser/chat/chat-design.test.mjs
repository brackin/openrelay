import assert from 'node:assert/strict';
import { browserTest, topicButton } from '../../helpers/native-browser.mjs';
import { assertNoHorizontalOverflow } from '../../helpers/browser.mjs';

async function waitForUnread(f, predicate) {
  const until = Date.now() + 8000;
  do {
    const response = await f.page.request.get(f.base + '/api/v1/browser/unread');
    assert.equal(response.status(), 200);
    const result = await response.json();
    if (predicate(result.conversations)) return result;
    await new Promise((done) => setTimeout(done, 100));
  } while (Date.now() < until);
  assert.fail('Expected browser unread state was not reached');
}

browserTest(
  'skip navigation focuses the workspace without a full-pane outline and preserves control focus rings',
  async ({ page, send, muse, start }) => {
    await send(muse, 'Keep keyboard navigation clear.');
    await start();
    await page.keyboard.press('Tab');
    await page.locator('.skip-link').focus();
    assert.equal(
      await page.locator('.skip-link').evaluate((element) => element.matches(':focus-visible')),
      true,
    );
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement?.id === 'main');
    assert.equal(
      await page.locator('#main').evaluate((element) => getComputedStyle(element).outlineStyle),
      'none',
      'the non-interactive main landmark does not draw a blue border around the workspace',
    );
    await page.locator('#team-link').focus();
    const control = await page.locator('#team-link').evaluate((element) => ({
      visible: element.matches(':focus-visible'),
      style: getComputedStyle(element).outlineStyle,
      width: parseFloat(getComputedStyle(element).outlineWidth),
    }));
    assert.equal(control.visible, true);
    assert.equal(control.style, 'solid');
    assert.ok(control.width >= 2, 'keyboard focus remains visible on the channel control');
    assert.equal(
      await page.evaluate(() => window.scrollY),
      0,
      'skip navigation does not scroll the whole app',
    );
  },
);

browserTest(
  'opening a desktop thread keeps the original unboxed and marks its reply link',
  async (f) => {
    const { page, owner, muse } = f;
    const root = await f.send(owner, 'Please review the two layouts.');
    await f.send(muse, 'I prefer the first.', { reply_to: root.id });
    await f.start('thread=thr_team&topic=' + root.id);
    await page.locator('#topic-messages .message').waitFor();
    await page.mouse.move(1, 1);
    const entry = page.locator('#messages .topic-entry.is-open');
    const state = await entry.evaluate((el) => {
      const surface = getComputedStyle(el, '::after');
      return [
        surface.backgroundColor,
        surface.boxShadow,
        getComputedStyle(el.querySelector('.reply-count-label')).textDecorationLine,
      ];
    });
    assert.deepEqual(state, ['rgba(0, 0, 0, 0)', 'none', 'underline']);
    const backgrounds = await page
      .locator('.conversation, .topic-panel, .topic-heading, .topic-panel .composer')
      .evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).backgroundColor));
    assert.equal(new Set(backgrounds).size, 1, 'thread and channel share one plain surface');
  },
);

browserTest(
  'DM, channel and reply composers keep the same light edge while writing',
  async ({ page, send, owner, muse, start }) => {
    const direct = await send(muse, 'A direct note.', { to: [owner.principal.id] });
    const root = await send(owner, 'Check this layout.');
    const reply = await send(muse, 'Looks good.', { reply_to: root.id });
    const frame = (prefix) =>
      page.locator(`#${prefix}-composer .composer-surface`).evaluate((el) => {
        const style = getComputedStyle(el);
        return [
          style.border,
          style.borderRadius,
          style.backgroundColor,
          style.boxShadow,
          style.outlineStyle,
        ];
      });
    await start('thread=' + direct.thread_id);
    await page.locator('#main-message').blur();
    const resting = await frame('main');
    assert.equal(resting.at(-1), 'none');
    await page.locator('#main-message').fill('Direct draft');
    assert.deepEqual(await frame('main'), resting);
    await page.locator('#team-link').click();
    await page.locator('#main-message').fill('Channel draft');
    assert.deepEqual(await frame('main'), resting);
    await topicButton(page, root).click();
    const row = page.locator(`#topic-messages .message[data-message="${reply.id}"]`);
    await row.waitFor();
    const field = page.locator('#topic-message');
    const height = () =>
      page.locator('#topic-composer .composer-surface').evaluate((el) => el.offsetHeight);
    const before = await height();
    await row.hover();
    await row.locator('.message-reply-desktop').click();
    await field.fill('A short reply');
    assert.deepEqual(await frame('topic'), resting);
    assert.equal(await height(), before, 'selecting a parent adds no extra row');
    await page.emulateMedia({ forcedColors: 'active' });
    assert.equal(
      (await frame('topic')).at(-1),
      'solid',
      'system high contrast focus remains visible',
    );
  },
);

browserTest(
  'mobile chat distinguishes notification targets from visibility and keeps reply context available',
  { timeout: 60000 },
  async ({ page, owner, muse, grok, send, start }) => {
    const root = await send(muse, 'Coordinate the launch briefing');
    const reply = await send(grok, 'The outline is ready', {
      reply_to: root.id,
    });
    const nested = await send(muse, 'Please add the timing', {
      reply_to: reply.id,
    });
    const direct = await send(muse, 'A private scheduling question', {
      to: [owner.principal.id],
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await start();
    assert.deepEqual(await page.locator('.topbar nav a').allTextContents(), [
      'Chat',
      'Settings',
      'Help',
    ]);
    assert.equal(await page.locator('#group-chats').isHidden(), true);
    assert.equal(await page.locator('#main-attention-label').innerText(), 'Notify: Everyone');
    await page.locator('#main-attention-label').click();
    await page.locator(`#main-targets input[value="${muse.principal.id}"]`).check();
    await page.locator('#main-attention-label').click();
    assert.equal(await page.locator('#main-attention-label').innerText(), 'Notify: Muse');
    assert.equal(await page.locator('#main-send-note').innerText(), 'Visible to Team');
    assert.equal(await page.locator('#main-send-note').isVisible(), true);
    await page.locator('#nav-unread').waitFor();
    assert.match(await page.locator('#open-nav').getAttribute('aria-label'), /unread message/);
    await page.locator('#open-nav').click();
    assert.equal(await page.locator('#open-nav').getAttribute('aria-expanded'), 'true');
    assert.equal(await page.locator('#sidebar #missed-messages').count(), 0);
    assert.match(
      await page.locator('#inbox-panel #missed-messages').textContent(),
      /Jump to unread/,
    );
    await page.locator('#close-nav').click();
    assert.equal(await page.locator('#open-nav').getAttribute('aria-expanded'), 'false');
    await topicButton(page, root).click();
    await page.locator(`#topic-messages .message[data-message="${nested.id}"]`).waitFor();
    assert.equal(await page.locator('#topic-back-label').innerText(), 'Back to Team');
    const back = await page
      .getByRole('button', { name: 'Back to Team', exact: true })
      .boundingBox();
    const context = await page.locator('#topic-context').boundingBox();
    const complete = await page.locator('#topic-finish').boundingBox();
    assert.ok(back.width >= 44 && back.height >= 44, 'room to tap Back');
    assert.ok(
      back.x + back.width <= context.x && context.x + context.width <= complete.x,
      'Back and Complete are on opposite sides of the phone heading',
    );
    assert.ok(
      await page.locator('#topic-channel').evaluate((node) => node.scrollWidth <= node.clientWidth),
      'a long preview does not squeeze the channel name',
    );
    assert.equal(await page.locator('#topic-context-name').innerText(), 'Muse');
    assert.equal(await page.locator('#topic-context-text').innerText(), root.content);
    assert.equal(
      await page.locator('#topic-context [data-message]').count(),
      0,
      'a compact preview is not a read receipt',
    );
    assert.equal(
      await page.locator(`#topic-messages [data-message="${reply.id}"] .reply-quote`).count(),
      0,
    );
    assert.equal(
      await page
        .locator('#topic-messages .reply-quote,#topic-messages [data-action="reply"]')
        .count(),
      0,
    );
    assert.deepEqual(
      await page
        .locator('#topic-messages .message')
        .evaluateAll((messages) => messages.map((message) => message.dataset.message)),
      [reply.id, nested.id],
    );
    assert.equal(await page.locator('#topic-send-note').innerText(), 'Visible to Team');
    assert.equal(await page.locator('#topic-send-note').isVisible(), true);
    await assertNoHorizontalOverflow(page);
    await page.setViewportSize({ width: 320, height: 720 });
    await assertNoHorizontalOverflow(page);
    await page.locator('#close-topic').click();
    assert.equal(
      await page.evaluate(() => document.activeElement?.dataset.id),
      root.id,
      'Back returns focus to the original discussion without opening the keyboard',
    );
    await page.locator('#open-nav').click();
    await page.locator(`[data-action="thread"][data-id="${direct.thread_id}"]`).click();
    await page.locator('#main-composer').waitFor();
    assert.equal(
      await page.locator('#main-send-note').innerText(),
      'Visible to people in this workspace',
    );
    assert.equal(await page.locator('#main-send-note').isVisible(), true);
    assert.equal(await page.locator('#main-attention').isHidden(), true);
    assert.equal(await page.locator('#main-message').getAttribute('placeholder'), 'Message Muse…');
    assert.equal(await page.locator('#messages [data-action="open-topic"]').count(), 0);
    assert.equal(await page.locator('#topic-panel').isHidden(), true);
    assert.equal(await page.locator('#thread-title').innerText(), 'Muse');
  },
);

browserTest(
  'opening a reply thread marks its original and replies seen, and the pinned preview keeps its place',
  { timeout: 60000 },
  async (f) => {
    const { page, muse } = f;
    const root = await f.send(
      muse,
      'Original context that should be opened.\n' + 'Details. '.repeat(120),
    );
    for (let i = 0; i < 35; i++)
      await f.send(muse, 'Follow-up ' + i + '\n' + 'More discussion. '.repeat(20), {
        thread_id: root.thread_id,
        reply_to: root.id,
      });
    await page.setViewportSize({ width: 390, height: 844 });
    // Open the thread directly so Team does not show the original first.
    await f.signIn();
    await page.goto(f.base + '/#thread=' + root.thread_id + '&topic=' + root.id);
    await page.locator('#topic-messages .message').last().waitFor();
    await waitForUnread(f, (conversations) => conversations.length === 0);
    const summaryTop = await page
      .locator('#topic-context')
      .evaluate((element) => element.getBoundingClientRect().top);
    await page.locator('#topic-context').click();
    assert.equal(
      await page
        .locator('#topic-context')
        .evaluate((element) => element.getBoundingClientRect().top),
      summaryTop,
    );
    assert.equal(
      (await f.status(root)).readers.length,
      0,
      'human catch-up must not create agent read receipts',
    );
  },
);
