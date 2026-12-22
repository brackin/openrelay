import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture as fixture } from '../helpers/native-browser.mjs';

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

test(
  'skip navigation focuses the workspace without a full-pane outline and preserves control focus rings',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await f.send(f.muse.token.token, 'Keep keyboard navigation clear.', { thread_id: f.team.id });
    await f.start();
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

test(
  'mobile chat distinguishes notification targets from visibility and keeps reply context available',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t),
      { page, owner, muse, grok, team } = f;
    const root = await f.send(muse.token.token, 'Coordinate the launch briefing', {
      thread_id: team.id,
    });
    const reply = await f.send(grok.token.token, 'The outline is ready', {
      thread_id: team.id,
      reply_to: root.id,
    });
    const nested = await f.send(muse.token.token, 'Please add the timing', {
      thread_id: team.id,
      reply_to: reply.id,
    });
    const direct = await f.send(muse.token.token, 'A private scheduling question', {
      to: [owner.principal.id],
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await f.start();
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
    assert.match(await page.locator('#missed-messages').innerText(), /Jump to unread/);
    await page.locator('#close-nav').click();
    assert.equal(await page.locator('#open-nav').getAttribute('aria-expanded'), 'false');
    await page.locator(`[data-action="open-topic"][data-id="${root.id}"]`).click();
    await page.locator(`#topic-messages .message[data-message="${nested.id}"]`).waitFor();
    assert.equal(await page.locator('#topic-back-label').innerText(), 'Back to Team');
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
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.setViewportSize({ width: 320, height: 720 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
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
      'Participants and workspace viewers can read this',
    );
    assert.equal(await page.locator('#main-send-note').isVisible(), true);
    assert.equal(await page.locator('#main-attention').isHidden(), true);
    assert.equal(await page.locator('#messages [data-action="open-topic"]').count(), 0);
    assert.equal(await page.locator('#topic-panel').isHidden(), true);
    assert.equal(await page.locator('#thread-title').innerText(), 'Muse');
  },
);

test(
  'opening a reply thread marks its original and replies seen, and the pinned preview keeps its place',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t),
      { page, muse, team } = f;
    const root = await f.send(
      muse.token.token,
      'Original context that should be opened.\n' + 'Details. '.repeat(120),
      { thread_id: team.id },
    );
    for (let i = 0; i < 35; i++)
      await f.send(muse.token.token, 'Follow-up ' + i + '\n' + 'More discussion. '.repeat(20), {
        thread_id: root.thread_id,
        reply_to: root.id,
      });
    await page.setViewportSize({ width: 390, height: 844 });
    // Open the thread directly so Team does not show the original first.
    const session = await page.request.post(f.base + '/api/v1/session', {
      headers: { Origin: f.base },
      data: { access_key: f.owner.access_key },
    });
    assert.equal(session.status(), 200);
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
