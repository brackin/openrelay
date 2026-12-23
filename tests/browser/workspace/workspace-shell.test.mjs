import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { nativeBrowserFixture as fixture, waitForAppIdle } from '../../helpers/native-browser.mjs';

const settle = (page) =>
  page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
async function discussion(f) {
  const root = await f.send(f.owner.access_key, 'What should we ship next?', {
    thread_id: f.team.id,
  });
  await f.send(
    f.muse.token.token,
    'An inbox that makes the messages waiting on you easy to find.',
    { thread_id: f.team.id, reply_to: root.id },
  );
  await f.send(
    f.grok.token.token,
    'Agreed. Keep the channel and its replies beside each other so we can follow the conversation.',
    { thread_id: f.team.id, reply_to: root.id },
  );
  return root;
}
async function assertFits(page, viewport) {
  const size = await page.evaluate(() => ({
    width: document.documentElement.scrollWidth,
    height: document.documentElement.scrollHeight,
    y: scrollY,
  }));
  assert.ok(
    size.width <= viewport.width + 1 && size.height <= viewport.height + 1,
    'the application stays within the viewport',
  );
  assert.equal(size.y, 0);
}

test(
  'the signed-in workspace has a full-height sidebar, aligned headers and persistent footer',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f,
      root = await discussion(f);
    // Enough conversations to overflow the list of single-line rows.
    for (let index = 0; index < 24; index++) {
      const person = await f.api('/agents', f.owner.access_key, {
        name: 'Teammate ' + (index + 1),
      });
      await f.send(person.token.token, 'I have the latest notes for our conversation.', {
        to: [f.owner.principal.id],
      });
    }
    const viewport = { width: 1440, height: 900 };
    await page.setViewportSize(viewport);
    await f.start();
    await page.locator('#main-message').fill('Keep my channel draft');
    await page.locator(`[data-action="open-topic"][data-id="${root.id}"]`).click();
    await page.locator('#topic-messages .message').last().waitFor();
    await page.locator('#topic-message').fill('Keep my thread draft');
    await settle(page);
    assert.equal(await page.locator('body > .topbar').isHidden(), true);
    const sidebar = await page.locator('#sidebar').boundingBox();
    assert.equal(sidebar.y, 0);
    assert.equal(sidebar.height, viewport.height);
    const headers = await Promise.all(
      ['.sidebar-top', '.conversation-heading', '.topic-heading'].map((selector) =>
        page.locator(selector).boundingBox(),
      ),
    );
    for (const header of headers) {
      assert.equal(header.y, 0);
      assert.ok(
        Math.abs(header.height - headers[0].height) <= 1,
        'all three headers share one baseline',
      );
    }
    assert.equal(await page.locator('#sidebar .brand').isVisible(), true);
    assert.ok(
      (await page.locator('#inbox-link').boundingBox()).y <
        (await page.locator('#team-link').boundingBox()).y,
      'Inbox precedes channels',
    );
    for (const [name, path] of [
      ['Settings', '/agents.html'],
      ['Help', '/guide.html'],
    ]) {
      const link = page.locator('.sidebar-footer').getByRole('link', { name, exact: true });
      assert.equal(await link.isVisible(), true);
      assert.equal(await link.getAttribute('href'), path);
    }
    const footerBefore = await page.locator('.sidebar-footer').boundingBox(),
      primaryBefore = await page.locator('.sidebar-navigation').boundingBox();
    await page.locator('.sidebar-lists').evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await settle(page);
    assert.ok(await page.locator('.sidebar-lists').evaluate((element) => element.scrollTop > 0));
    assert.deepEqual(
      await page.locator('.sidebar-footer').boundingBox(),
      footerBefore,
      'scrolling a long navigation list does not move the account footer',
    );
    assert.deepEqual(
      await page.locator('.sidebar-navigation').boundingBox(),
      primaryBefore,
      'Tasks and Inbox remain visible while conversations scroll',
    );
    assert.equal(await page.locator('#main-message').inputValue(), 'Keep my channel draft');
    assert.equal(await page.locator('#topic-message').inputValue(), 'Keep my thread draft');
    await assertFits(page, viewport);
    await page.locator('.sidebar-lists').evaluate((element) => {
      element.scrollTop = 0;
    });
    const proof = resolve('test-results/browser/workspace-shell');
    await mkdir(proof, { recursive: true });
    await page.screenshot({ path: resolve(proof, 'desktop.png') });
  },
);

test(
  'compact navigation retains its brand, Inbox and footer without squeezing the transcript',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f,
      root = await discussion(f);
    await f.start();
    const proof = resolve('test-results/browser/workspace-shell');
    await mkdir(proof, { recursive: true });
    for (const viewport of [
      { width: 900, height: 650 },
      { width: 390, height: 720 },
      { width: 320, height: 500 },
    ]) {
      await page.setViewportSize(viewport);
      await page.locator('#open-nav').click();
      await settle(page);
      assert.equal(await page.locator('#sidebar').isVisible(), true);
      assert.equal(await page.locator('#conversation').isHidden(), true);
      assert.equal(await page.locator('#sidebar .brand').isVisible(), true);
      assert.equal(await page.locator('#inbox-link').isVisible(), true);
      for (const selector of ['.sidebar-top', '.sidebar-footer', '#close-nav']) {
        const box = await page.locator(selector).boundingBox();
        assert.ok(
          box &&
            box.x >= 0 &&
            box.y >= 0 &&
            box.x + box.width <= viewport.width + 1 &&
            box.y + box.height <= viewport.height + 1,
          selector + ' fits on a compact screen',
        );
      }
      if (viewport.width <= 720)
        for (const link of await page.locator('.sidebar-footer nav a').all())
          assert.ok((await link.boundingBox()).height >= 44);
      await assertFits(page, viewport);
      if (viewport.width === 320)
        await page.screenshot({ path: resolve(proof, 'mobile-navigation.png') });
      await page.locator('#close-nav').click();
      assert.equal(await page.locator('#conversation').isVisible(), true);
      await page.locator(`[data-action="open-topic"][data-id="${root.id}"]`).click();
      await page.locator('#topic-messages .message').last().waitFor();
      assert.equal(await page.locator('#conversation').isVisible(), viewport.width >= 800);
      const composer = await page.locator('#topic-composer').boundingBox();
      assert.ok(composer.y >= 0 && composer.y + composer.height <= viewport.height + 1);
      await assertFits(page, viewport);
      if (viewport.width === 320)
        await page.screenshot({ path: resolve(proof, 'mobile-thread.png') });
      await page.locator('#close-topic').click();
      await waitForAppIdle(page);
    }
  },
);

test(
  'signed-out chat opens the one sign-in page with the normal header and an accessible form',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await page.setViewportSize({ width: 390, height: 500 });
    await page.goto(f.base);
    await page.locator('#auth-form').waitFor();
    assert.equal(
      new URL(page.url()).pathname + new URL(page.url()).hash,
      '/manage.html#return=%2F',
    );
    assert.equal(await page.locator('body > .topbar').isVisible(), true);
    await page.locator('#auth-key').scrollIntoViewIfNeeded();
    await page.locator('#auth-key').fill('A test entry');
    assert.equal(await page.locator('#auth-key').inputValue(), 'A test entry');
  },
);

test(
  'sidebar lists direct and group chats under their own headings, with group chats always shown',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const direct = await f.send(f.muse.token.token, 'A direct preview', {
      to: [f.owner.principal.id],
    });
    const group = (
      await f.api('/threads', f.owner.access_key, {
        kind: 'group',
        title: 'Shared working notes',
        members: [f.muse.principal.id, f.grok.principal.id],
      })
    ).thread;
    await f.send(f.grok.token.token, 'A group update', { thread_id: group.id });
    await f.start();
    assert.equal(await page.locator(`#dm-list [data-id="${direct.thread_id}"]`).count(), 1);
    // Group chats show under their own heading, with no toggle to open first.
    const groupRow = page.locator(`#group-list [data-id="${group.id}"]`);
    assert.equal(await groupRow.isVisible(), true);
    assert.equal(await page.locator('#group-chats-title').textContent(), 'Group chats');
    assert.equal(await page.locator('#group-chats details, #group-chats summary').count(), 0);
    await groupRow.locator('.conversation-unread').waitFor();
    assert.equal(
      await page.locator(`#dm-list [data-id="${direct.thread_id}"] .thread-preview`).count(),
      0,
      'agent rows use name and activity without a third line',
    );
    assert.equal(
      await page.locator(`#dm-list [data-id="${direct.thread_id}"]`).getAttribute('title'),
      'A direct preview',
    );
    await groupRow.click();
    await page.locator('#messages').getByText('A group update', { exact: true }).waitFor();
    await page.reload();
    await page.locator(`#group-list [data-id="${group.id}"].selected`).waitFor();
  },
);

test(
  'switching between Chat, Inbox, Tasks and Waiting on you retains the header baseline on desktop and short phones',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await f.start();
    for (const viewport of [
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
      { width: 320, height: 500 },
    ]) {
      await page.setViewportSize(viewport);
      const headers = [];
      for (const [hash, selector] of [
        ['thread=thr_team', '.conversation-heading'],
        ['view=inbox', '.inbox-heading'],
        ['view=waiting', '.waiting-heading'],
        ['view=tasks', '.tasks-heading'],
      ]) {
        await page.goto(f.base + '/#' + hash);
        await page.locator(selector).waitFor({ state: 'visible' });
        await waitForAppIdle(page);
        headers.push(await page.locator(selector).boundingBox());
        await assertFits(page, viewport);
      }
      for (const header of headers) {
        assert.equal(header.y, headers[0].y);
        assert.ok(
          Math.abs(header.height - headers[0].height) <= 1,
          'surface switches do not move the content baseline: ' +
            JSON.stringify({ viewport, headers }),
        );
      }
      if (viewport.width === 320) {
        await page.locator('#tasks-open-nav').click();
        for (const selector of [
          '#team-link',
          '#random-link',
          '#tasks-link',
          '#inbox-link',
          '#waiting-link',
        ]) {
          assert.ok(
            (await page.locator(selector).boundingBox()).height >= 44,
            selector + ' stays usable in a short window',
          );
        }
      }
    }
  },
);

test(
  'conversations between agents fold under Between agents, which remembers being opened',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const between = await f.send(f.muse.token.token, 'Agents comparing notes', {
      to: [f.grok.principal.id],
    });
    await f.start();
    const toggle = page.locator('#agent-chats-toggle'),
      row = page.locator(`#agent-list [data-id="${between.thread_id}"]`);
    await page.locator('#agent-chats').waitFor();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await page.locator('#agent-chats-count').textContent(), '1');
    assert.equal(await row.isVisible(), false, 'folded by default');
    assert.equal(await page.locator(`#group-list [data-id="${between.thread_id}"]`).count(), 0);
    await toggle.locator('.conversation-unread').waitFor();
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    await row.waitFor();
    assert.equal(
      await toggle.locator('.conversation-unread').count(),
      0,
      'open, each row shows its own dot',
    );
    assert.deepEqual(
      await row
        .locator('.conversation-avatar-stack .avatar img')
        .evaluateAll((images) => images.map((image) => image.getAttribute('src')).sort()),
      ['/avatars/grok.svg', '/avatars/muse.svg'],
      'the conversation uses the agent icons selected at setup',
    );
    await page.reload();
    await page.locator('#workspace').waitFor({ state: 'visible' });
    await row.waitFor();
    await toggle.click();
    await row.waitFor({ state: 'hidden' });
    // Opening a conversation between agents unfolds the section for it; folding it then sticks.
    await f.start('thread=' + between.thread_id);
    await row.waitFor();
    assert.equal(await row.getAttribute('aria-pressed'), 'true');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    await toggle.click();
    await row.waitFor({ state: 'hidden' });
    await f.refresh();
    assert.equal(await row.isVisible(), false);
  },
);

test('the new message picker closes with Escape or a click elsewhere', async (t) => {
  const f = await fixture(t),
    { page } = f;
  await f.start();
  const opener = page.locator('#new-dm'),
    form = page.locator('#new-dm-form');
  await opener.click();
  await form.waitFor();
  assert.equal(await opener.getAttribute('aria-expanded'), 'true');
  await page.keyboard.press('Escape');
  await form.waitFor({ state: 'hidden' });
  assert.equal(await opener.getAttribute('aria-expanded'), 'false');
  assert.equal(await opener.evaluate((element) => element === document.activeElement), true);
  await opener.click();
  await form.waitFor();
  await page.locator('#thread-title').click();
  await form.waitFor({ state: 'hidden' });
  assert.equal(await opener.getAttribute('aria-expanded'), 'false');
});
