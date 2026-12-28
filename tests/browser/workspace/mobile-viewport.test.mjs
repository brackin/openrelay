import assert from 'node:assert/strict';
import { test } from 'node:test';
import { webkit } from 'playwright';
import {
  nativeBrowserFixture,
  waitForAppIdle,
  topicButton,
} from '../../helpers/native-browser.mjs';
import { settleLayout, assertNoHorizontalOverflow } from '../../helpers/browser.mjs';

// Safari's small and large viewports on the cover and inner screens, both orientations.
// https://webkit.org/blog/18486/webkit-features-for-safari-27-1/
const folded = [382, 580],
  open = [669, 867],
  // The Home Screen status strip can consume either the top or the side of the display.
  home = [867, 669],
  wide = [951, 585],
  short = [594, 368];
const settingsLink = '#sidebar .workspace-links a[href="/agents.html"]';
const folds = [
  folded,
  [382, 618],
  open,
  [669, 902],
  wide,
  [951, 620],
  home,
  [385, 571],
  [385, 609],
  short,
  [594, 406],
  folded,
];

async function phone(t) {
  const f = await nativeBrowserFixture(t, {
    launch: process.env.OPENRELAY_MOBILE_ENGINE === 'webkit' ? () => webkit.launch() : undefined,
    pageOptions: {
      viewport: { width: folded[0], height: folded[1] },
      deviceScaleFactor: 2,
      hasTouch: true,
      isMobile: true,
      reducedMotion: 'reduce',
    },
  });
  for (let i = 0; i < 9; i++)
    await f.send(
      i % 2 ? f.owner : f.muse,
      'The launch checklist is ready for review. What shall we show in the walkthrough? ' + i,
    );
  const root = await f.send(f.owner, 'What should we show first?');
  for (let i = 0; i < 8; i++)
    await f.send(
      i % 2 ? f.grok : f.muse,
      'We can open a thread during the team demo and reply to everyone. ' + i,
      { reply_to: root.id },
    );
  await f.send(f.muse, 'Please check the launch timeline.', {
    to: [f.owner.principal.id],
  });
  await f.start();
  const { page } = f;
  return {
    page,
    async ask() {
      const response = await fetch(f.base + '/api/v1/topics/' + root.id + '/owner-question', {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer ' + f.muse.token.token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ question: 'Who can walk us through the project? '.repeat(5) }),
      });
      assert.equal(response.status, 200);
    },
    async thread() {
      await topicButton(page, root).tap();
      await page.locator('#topic-messages .message').last().waitFor();
      await waitForAppIdle(page);
    },
  };
}

async function resize(page, [width, height]) {
  await page.setViewportSize({ width, height });
  await settleLayout(page);
}

// Playwright touch contexts have no system keyboard. Keep the layout viewport constant
// and move the smaller visible rectangle as Safari does when focusing an input.
async function keyboard(page, height, top = 0, scale = 1) {
  await page.evaluate(
    ({ height, top, scale }) => {
      const view = window.visualViewport;
      for (const [key, value] of Object.entries({ height, offsetTop: top, scale })) {
        if (height) Object.defineProperty(view, key, { configurable: true, value });
        else delete view[key];
      }
      view.dispatchEvent(new Event('resize'));
      view.dispatchEvent(new Event('scroll'));
    },
    { height, top, scale },
  );
  await settleLayout(page);
}

async function assertVisible(page, selector) {
  const fit = await page.locator(selector).evaluate((el) => {
    const r = el.getBoundingClientRect(),
      v = window.visualViewport;
    return (
      r.width > 0 &&
      r.height > 0 &&
      r.top >= v.offsetTop - 1 &&
      r.bottom <= v.offsetTop + v.height + 1 &&
      r.left >= -1 &&
      r.right <= v.width + 1 &&
      el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
    );
  });
  assert.ok(fit, selector + ' visible and reachable at ' + JSON.stringify(page.viewportSize()));
}
const distance = (page, selector) =>
  page.locator(selector).evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);

test('the cover composer sits low and the Home Screen and Safari show a persistent landscape sidebar', async (t) => {
  const { page } = await phone(t);
  await page.locator('#main-message').fill('Demo from my phone');
  for (const size of [folded, [382, 618], open, [669, 951], [385, 571]]) {
    await resize(page, size);
    const card = await page.locator('#main-composer .composer-surface').boundingBox();
    const gap = size[1] - card.y - card.height;
    assert.ok(gap >= 4 && gap <= 10, 'composer bottom clearance at ' + size + ' was ' + gap);
    const disclosure = await page.locator('#main-send-note').boundingBox();
    assert.ok(disclosure.y >= card.y && disclosure.y + disclosure.height <= card.y + card.height);
    await assertVisible(page, '#main-send');
    await assertVisible(page, '#open-nav');
  }
  await page.locator('#open-nav').tap();
  for (const size of [home, wide, [951, 620], [840, 520]]) {
    await resize(page, size);
    await assertVisible(page, '#team-link');
    await assertVisible(page, '#main-message');
    assert.equal(await page.locator('#open-nav').isVisible(), false);
    assert.equal(await page.locator('#close-nav').isVisible(), false);
    assert.equal(await page.locator('#open-nav').getAttribute('aria-expanded'), 'false');
    const sidebar = await page.locator('#sidebar').boundingBox(),
      chat = await page.locator('#conversation').boundingBox();
    assert.ok(
      sidebar.width >= 180 && sidebar.width <= 220 && sidebar.x + sidebar.width <= chat.x + 1,
    );
    assert.ok(chat.width >= 600);
  }
  await resize(page, home);
  for (const view of ['tasks', 'inbox', 'waiting', 'team']) {
    await page.locator('#' + view + '-link').tap();
    const panel = view === 'team' ? '#conversation' : '#' + view + '-panel';
    await page.locator(panel).waitFor();
    await assertVisible(page, '#' + view + '-link');
    assert.ok((await page.locator(panel).boundingBox()).x >= 180);
  }
  await resize(page, folded);
  await assertVisible(page, '#open-nav');
  assert.equal(await page.locator('#sidebar').isVisible(), false);
  assert.equal(await page.locator('#main-message').inputValue(), 'Demo from my phone');
});

test('Home Screen rotation keeps the status strip, home indicator and keyboard clear of controls', async (t) => {
  const { page } = await phone(t);
  // Native insets are zero in Playwright. Vary the CSS inputs on the real app shell.
  async function insets(top, right, bottom, left) {
    await page.evaluate(
      (values) => {
        for (const [edge, value] of Object.entries(values))
          document.documentElement.style.setProperty('--safe-' + edge, value + 'px');
      },
      { top, right, bottom, left },
    );
    await settleLayout(page);
  }
  await resize(page, [669, 951]);
  await insets(84, 0, 34, 0);
  const card = await page.locator('#main-composer .composer-surface').boundingBox();
  assert.equal((await page.locator('#workspace').boundingBox()).y, 84);
  assert.equal(card.y + card.height, 951 - 34);
  await assertVisible(page, '#open-nav');
  await page.locator('#open-nav').tap();
  await resize(page, [951, 669]);
  for (const right of [84, 0]) {
    await insets(0, right, 20, 84 - right);
    const rail = await page.locator('#sidebar').boundingBox();
    const chat = await page.locator('#conversation').boundingBox();
    assert.equal(rail.x, 84 - right);
    assert.equal(chat.x + chat.width, 951 - right);
    await assertVisible(page, '#team-link');
    await assertVisible(page, '#main-send');
  }
  await page.locator('#main-message').focus();
  await keyboard(page, 250, 60);
  await assertVisible(page, '#main-send');
  for (const selector of ['#team-link', '#logout']) {
    await page.locator(selector).scrollIntoViewIfNeeded();
    await assertVisible(page, selector);
  }
  await keyboard(page);
  await assertVisible(page, '#team-link');
});

test('folding keeps both drafts, the latest messages and a readable side-by-side thread', async (t) => {
  const { page, thread } = await phone(t);
  const draft = page.locator('#main-message'),
    reply = page.locator('#topic-message');
  await draft.fill('Channel note');
  for (const size of [...folds, [390, 844], [320, 568], folded]) {
    await resize(page, size);
    assert.ok((await distance(page, '#message-scroll')) <= 2, 'channel stays pinned at ' + size);
    await assertVisible(page, '#main-send');
  }
  await thread();
  await reply.fill('Thread note');
  for (const size of [...folds, wide, open, folded]) {
    await resize(page, size);
    assert.equal(await draft.inputValue(), 'Channel note');
    assert.equal(await reply.inputValue(), 'Thread note');
    assert.equal(await page.locator('#conversation').isVisible(), size[0] >= 800);
    assert.ok((await distance(page, '#topic-scroll')) <= 2, 'thread stays pinned at ' + size);
    await assertVisible(page, '#topic-send');
    await assertVisible(page, '#close-topic');
    await assertNoHorizontalOverflow(page);
    if (size[0] >= 800) {
      await assertVisible(page, '#team-link');
      assert.ok((await page.locator('#conversation').boundingBox()).width >= 300);
      assert.ok((await page.locator('#topic-panel').boundingBox()).width >= 300);
      assert.ok(
        (await distance(page, '#message-scroll')) <= 2,
        'channel returns at the latest message',
      );
      await assertVisible(page, '#main-send');
      assert.ok(await page.locator('#topic-context-text').evaluate((el) => el.clientWidth >= 140));
    }
  }
  await page.locator('#topic-scroll').evaluate((el) => {
    el.scrollTop = 32;
  });
  await settleLayout(page);
  await resize(page, short);
  assert.ok(
    (await distance(page, '#topic-scroll')) > 100,
    'a reader looking back is not pulled to the end',
  );
});

test('the keyboard leaves Send and Reply in reach without reflowing on pinch zoom', async (t) => {
  const { page, thread } = await phone(t);
  await keyboard(page, 290, 60, 2);
  assert.equal((await page.locator('#workspace').boundingBox()).height, folded[1]);
  await keyboard(page);
  for (const pane of ['main', 'topic']) {
    if (pane === 'topic') await thread();
    const input = page.locator('#' + pane + '-message');
    await input.tap();
    await input.fill('A line of a longer message.\n'.repeat(8));
    await keyboard(page, 260, 52);
    await assertVisible(page, '#' + pane + '-message');
    await assertVisible(page, '#' + pane + '-send');
    await assertVisible(page, '#' + pane + '-attention-label');
    assert.ok(
      (await page.locator(pane === 'main' ? '#message-scroll' : '#topic-scroll').boundingBox())
        .height >= 40,
    );
    await keyboard(page);
    await resize(page, short);
    await keyboard(page, 152, 110);
    for (const suffix of ['message', 'send', 'attention-label', 'send-note'])
      await assertVisible(page, '#' + pane + '-' + suffix);
    await keyboard(page);
    await resize(page, folded);
    await input.fill('Draft for ' + pane);
    await keyboard(page, 278, 46);
    await assertVisible(page, '#' + pane + '-send');
    if (pane === 'topic') {
      await page.locator('#topic-send').tap();
      await page.locator('#topic-messages').getByText('Draft for topic', { exact: true }).waitFor();
      await waitForAppIdle(page);
      assert.equal(
        await page.locator('#topic-messages').getByText('Draft for topic', { exact: true }).count(),
        1,
      );
      assert.equal(await page.locator('#main-message').inputValue(), 'Draft for main');
    }
    await keyboard(page);
    await input.blur();
  }
});

test('a long owner question leaves the reply and Resolve controls reachable', async (t) => {
  const { page, thread, ask } = await phone(t);
  await ask();
  await thread();
  await page.locator('#topic-question').waitFor();
  await page.locator('#topic-message').fill('I can cover that.');
  for (const [size, height, top] of [
    [folded, 260, 52],
    [wide, 260, 60],
    [short, 152, 110],
  ]) {
    await resize(page, size);
    await keyboard(page, height, top);
    await assertVisible(page, '#topic-send');
    await assertVisible(page, '#topic-message');
    await assertVisible(page, '#topic-send-note');
    await assertVisible(page, '#topic-question .owner-question-resolve');
    await keyboard(page);
  }
  await page.locator('#topic-question .owner-question-resolve').tap();
  await page.locator('#topic-question').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#topic-message').inputValue(), 'I can cover that.');
  await assertVisible(page, '#close-topic');
});

test('the search input and results stay reachable above a panned keyboard', async (t) => {
  const { page } = await phone(t);
  await page.locator('#open-nav').tap();
  await page.locator('#open-search').tap();
  const input = page.locator('#search-input');
  await input.fill('launch');
  await page.locator('.search-result').first().waitFor();
  for (const [size, height, top] of [
    [folded, 260, 52],
    [short, 170, 78],
    [wide, 288, 98],
    [open, 450, 0],
    [wide, wide[1], 0],
  ]) {
    await resize(page, size);
    await keyboard(page, height, top);
    await assertVisible(page, '#search-input');
    await assertVisible(page, '#search-close');
    const rect = await page.locator('#search-dialog').boundingBox();
    assert.ok(
      rect.y >= top - 1 && rect.y + rect.height <= top + height + 1,
      'search dialog above keyboard at ' + size,
    );
    await page.locator('.search-result').last().scrollIntoViewIfNeeded();
    await assertVisible(page, '.search-results li:last-child .search-result');
    await assertVisible(page, '#search-input');
    await keyboard(page);
  }
  await page.locator('#search-close').tap();
  await page.locator('#search-dialog').waitFor({ state: 'hidden' });
});

test('task editing scrolls within the space above the keyboard on both displays', async (t) => {
  const { page } = await phone(t);
  await page.locator('#open-nav').tap();
  await page.locator('#tasks-link').tap();
  await page.getByRole('button', { name: 'New task', exact: true }).tap();
  const title = page.locator('#task-title-input');
  await title.fill('Review the launch plan');
  const form = page.locator('.task-dialog');
  for (const [size, height, top] of [
    [folded, 260, 52],
    [short, 170, 78],
    [wide, 288, 98],
    [open, 450, 0],
  ]) {
    await resize(page, size);
    await keyboard(page, height, top);
    const rect = await form.boundingBox();
    assert.ok(
      rect.y >= top - 1 && rect.y + rect.height <= top + height + 1,
      'task dialog above keyboard at ' + size,
    );
    assert.equal(await title.inputValue(), 'Review the launch plan');
    await page.locator('[data-task-submit]').scrollIntoViewIfNeeded();
    await assertVisible(page, '[data-task-submit]');
    await form.evaluate((el) => {
      el.scrollTop = 0;
    });
    await keyboard(page);
  }
  await page.getByRole('button', { name: 'Cancel', exact: true }).tap();
  await form.waitFor({ state: 'hidden' });
});

test('a keyboard over the drawer or rail leaves the full menu scrollable', async (t) => {
  const { page } = await phone(t);
  await page.locator('#open-nav').tap();
  for (const [size, height] of [
    [[390, 744], 400],
    [[390, 744], 260],
    [short, 160],
    [wide, 260],
    [[1024, 768], 240],
  ]) {
    await resize(page, size);
    await keyboard(page, height, 52);
    // Playwright can scroll even an overflow:hidden parent. Require a user-scrollable rail.
    assert.match(
      await page.locator('#sidebar').evaluate((node) => getComputedStyle(node).overflowY),
      /^(auto|scroll)$/,
    );
    const footer = size[0] >= 840 && size[1] >= 500 ? '#logout' : settingsLink;
    for (const selector of ['#team-link', footer, '#tasks-link']) {
      await page.locator(selector).scrollIntoViewIfNeeded();
      await assertVisible(page, selector);
    }
    await keyboard(page);
    await assertVisible(page, footer);
  }
});

test('the short landscape menu fits workspace actions, channels and the route to Settings', async (t) => {
  const { page } = await phone(t);
  await page.locator('#open-nav').tap();
  await page.locator('#inbox-link').tap();
  await page.locator('#missed-messages').waitFor();
  await page.locator('#inbox-open-nav').tap();
  for (const size of [short, [594, 406], [568, 320], folded]) {
    await resize(page, size);
    await page.locator('#close-nav').tap();
    for (const selector of ['#waiting-link', '#missed-messages']) {
      await assertVisible(page, selector);
      assert.ok((await page.locator(selector).boundingBox()).height >= 44);
    }
    await page.locator('#inbox-open-nav').tap();
    const list = await page.locator('.sidebar-lists').boundingBox();
    assert.ok(list.height >= 100, 'channel list height at ' + size + ' was ' + list.height);
    assert.equal(await page.isVisible('#logout'), false);
    for (const selector of ['#tasks-link', '#inbox-link', '#team-link', settingsLink]) {
      await assertVisible(page, selector);
      assert.ok((await page.locator(selector).boundingBox()).height >= 44);
    }
  }
  await resize(page, short);
  await page.locator('#dm-list .thread-item').first().tap();
  await assertVisible(page, '#main-message');
});

test('a phone signs out through Settings and can cancel safely', async (t) => {
  const { page } = await phone(t);
  await resize(page, [320, 568]);
  await page.locator('#open-nav').tap();
  assert.equal(await page.isVisible('#logout'), false);
  await page.locator(settingsLink).tap();
  await page.locator('#access-tab').tap();
  await page.locator('#logout').tap();
  const dialog = page.getByRole('dialog', { name: 'Sign out?' });
  await dialog.waitFor();
  await assertNoHorizontalOverflow(page);
  for (const name of ['Cancel', 'Sign out']) {
    const button = dialog.getByRole('button', { name, exact: true });
    const bounds = await button.boundingBox();
    assert.ok(bounds.height >= 44 && bounds.y + bounds.height <= 568);
  }
  await dialog.getByRole('button', { name: 'Cancel' }).tap();
  await dialog.waitFor({ state: 'hidden' });
  await assertVisible(page, '#logout');
});

test('channel and Settings forms keep fields and actions reachable above the keyboard', async (t) => {
  const { page } = await phone(t);
  async function check(dialog, field, action) {
    for (const [size, height, top] of [
      [folded, 260, 52],
      [short, 170, 78],
    ]) {
      await resize(page, size);
      await page.locator(field).tap();
      await keyboard(page, height, top);
      await assertVisible(page, dialog);
      // Opening the keyboard must reveal the field before typing or manually scrolling.
      await assertVisible(page, field);
      await page.locator(action).evaluate((node) => node.scrollIntoView({ block: 'center' }));
      // A repeated viewport event must leave the manually scrolled action reachable.
      await keyboard(page, height, top);
      await assertVisible(page, action);
      await keyboard(page);
    }
  }

  await page.locator('#open-nav').tap();
  await page.locator('#new-channel').tap();
  await page.locator('#channel-name').fill('Research');
  await check('#channel-dialog', '#channel-name', '#channel-submit');
  await page.locator('#channel-cancel').tap();

  await page.goto(new URL('/agents.html', page.url()).href);
  await page.locator('.agent-name-button').first().tap();
  await page.locator('#agent-instructions summary').tap();
  await page.locator('#role-text').fill('Review project notes.');
  await check('#agent-dialog', '#role-text', '#role-save');
  await page.locator('#role-text').fill('');
  await page.locator('#agent-detail-close').tap();

  await page.locator('#access-tab').tap();
  await page.locator('#edit-account').tap();
  await check('#modal', '#field-name', '#modal-submit');
});

test('the phone chat list opens on the selected conversation and keeps a reading position and draft', async (t) => {
  const { page } = await phone(t);
  await resize(page, [390, 744]);
  await page.locator('#main-message').fill('Still writing in Team');
  const pane = page.locator('#message-scroll');
  const top = await pane.evaluate((node) => (node.scrollTop = 90));
  await page.locator('#open-nav').tap();
  await page.locator('#team-link').tap();
  await waitForAppIdle(page);
  assert.equal(await pane.evaluate((node) => node.scrollTop), top);
  assert.equal(await page.locator('#main-message').inputValue(), 'Still writing in Team');

  await page.locator('#open-nav').tap();
  await page.locator('#dm-list .thread-item').first().tap();
  await page.locator('#main-message').fill('Private draft');
  await keyboard(page, 220, 52);
  await page.locator('#open-nav').press('Enter');
  const current = '#dm-list .thread-item.selected';
  await page.locator(current).waitFor();
  assert.ok(await page.locator(current).evaluate((row) => row === document.activeElement));
  await assertVisible(page, current);
  await page.keyboard.press('Escape');
  await keyboard(page);
  assert.equal(await page.locator('#main-message').inputValue(), 'Private draft');
  await page.locator('#open-nav').tap();
  await page.locator('#team-link').tap();
  await waitForAppIdle(page);
  assert.equal(await page.locator('#main-message').inputValue(), 'Still writing in Team');
});
