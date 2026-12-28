import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  browserTest,
  dispatchOnline,
  holdRequest,
  nativeBrowserFixture,
  waitForAppIdle,
} from '../../helpers/native-browser.mjs';

browserTest('Cmd/Ctrl+K keeps the chosen chat when search results arrive', async (f) => {
  const { page, owner, muse, grok } = f;
  await f.api('/channels', owner.access_key, { title: 'Muse research' });
  const direct = await f.send(muse, 'Owner update', { to: [owner.principal.id] });
  await f.send(muse, 'Activity preview', { to: [grok.principal.id] });
  const post = await f.send(owner, 'Muse research notes');
  await f.start();
  await page.locator('#main-message').fill('Keep this draft');
  const searches = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === '/api/v1/search') searches.push(url.searchParams.get('q'));
    if (url.pathname === '/api/v1/threads' && request.method() === 'POST') searches.push('new DM');
  });
  await page.keyboard.press('Control+k');
  const input = page.getByRole('combobox', { name: 'Search messages and chats' });
  assert.equal(await page.locator('.search-section').innerText(), 'Recent');
  const chats = page.locator('.search-chat-name');
  assert.deepEqual(await chats.allTextContents(), ['Muse', 'Muse research', 'Team']);
  await input.press('ArrowUp');
  await input.press('Enter');
  assert.equal(await page.locator('#main-message').inputValue(), 'Keep this draft');
  await page.keyboard.press('Control+k');
  const delayed = await holdRequest(page, '**/api/v1/search?*');
  try {
    await input.fill('muse');
    await delayed.requested;
    assert.deepEqual(searches, ['muse']);
    assert.equal(
      await input.getAttribute('aria-activedescendant'),
      'search-chat-' + direct.thread_id,
    );
    assert.equal(await page.locator('.search-chat', { hasText: 'Read only' }).count(), 1);
    assert.doesNotMatch(await page.locator('#search-results').innerText(), /Activity preview/);
    await input.press('ArrowDown');
    assert.equal(
      await page.locator('.search-chat.is-active .search-chat-name').innerText(),
      'Muse research',
    );
  } finally {
    delayed.release();
  }
  await page.locator(`.search-result[data-message="${post.id}"]`).waitFor();
  assert.deepEqual(await page.locator('.search-section').allTextContents(), ['Go to', 'Messages']);
  assert.equal(
    await page.locator('.search-chat.is-active .search-chat-name').innerText(),
    'Muse research',
  );
  await input.press('Enter');
  await page.locator('#thread-title', { hasText: 'Muse research' }).waitFor();
  await page.keyboard.press('Control+k');
  assert.equal(await input.inputValue(), '');
  await input.fill('#team');
  await input.press('Enter');
  await page.locator('#thread-title', { hasText: 'Team' }).waitFor();
  assert.equal(await page.locator('#main-message').inputValue(), 'Keep this draft');
  await page.keyboard.press('Control+k');
  await input.fill('release');
  await input.press('Escape');
  assert.equal(await page.locator('#search-dialog').isVisible(), false);
  assert.equal(await page.inputValue('#main-message'), 'Keep this draft');
});

browserTest('Go to reuses workspace navigation and keeps channel matches reachable', async (f) => {
  const { page, owner } = f;
  await f.api('/channels', owner.access_key, { title: 'Tasks review' });
  await f.start();
  const input = page.locator('#search-input');
  for (const name of ['Tasks', 'Inbox', 'Settings']) {
    await page.keyboard.press('Control+k');
    await input.fill(name.toLowerCase());
    const active = page.locator('#search-results [aria-selected="true"]');
    assert.equal(await active.innerText(), name);
    if (name === 'Tasks') {
      await input.press('ArrowDown');
      assert.match(await active.innerText(), /Tasks review/);
      await input.press('ArrowUp');
    }
    await input.press('Enter');
    if (name === 'Settings') await page.waitForURL('**/agents.html*');
    else await page.locator('#' + name.toLowerCase() + '-panel').waitFor();
  }
});

test('phone search keeps existing DMs selectable when message search goes offline', async (t) => {
  const f = await nativeBrowserFixture(t, {
    pageOptions: { viewport: { width: 320, height: 500 }, hasTouch: true },
  });
  const { page, owner, muse } = f;
  const direct = await f.send(muse, 'Open the existing chat', { to: [owner.principal.id] });
  await f.start();
  await page.locator('#open-nav').tap();
  await page.locator('#open-search').tap();
  await page.context().setOffline(true);
  await page.waitForFunction(() => !navigator.onLine);
  const input = page.locator('#search-input');
  await input.fill('@Muse');
  const option = page.getByRole('option', { name: 'Muse Direct message' });
  await page.locator('#search-status', { hasText: 'Reconnect to search messages.' }).waitFor();
  assert.equal(await option.getAttribute('aria-selected'), 'true');
  const bounds = await option.boundingBox();
  assert.ok(bounds.height >= 44 && bounds.x + bounds.width <= 320);
  await page.context().setOffline(false);
  await option.tap();
  await page.locator(`#messages .message[data-message="${direct.id}"]`).waitFor();
  assert.equal(
    await page.locator('#workspace').evaluate((node) => node.classList.contains('nav-open')),
    false,
  );
});

browserTest('a channel removed while the switcher is open cannot be reopened', async (f) => {
  const { page, base, owner } = f;
  const { thread } = await f.api('/channels', owner.access_key, { title: 'Research' });
  await f.start();
  await page.locator('#open-search').click();
  await page.locator('#search-input').fill('#Research');
  await page.locator('#search-status', { hasText: 'No matching messages.' }).waitFor();
  assert.equal(await page.locator('.search-chat.is-active').count(), 1);
  const response = await fetch(base + '/api/v1/channels/' + thread.id, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer ' + owner.access_key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: thread.title, last_message_seq: null }),
  });
  assert.equal(response.status, 200);
  await dispatchOnline(page);
  await page.locator('#custom-channels button').waitFor({ state: 'detached' });
  await page.locator('#search-input').press('Enter');
  await page.locator('#search-status', { hasText: 'no longer available' }).waitFor();
  await waitForAppIdle(page);
  assert.equal(await page.locator('.search-chat').count(), 0);
  assert.equal(await page.locator('#thread-title').textContent(), 'Team');
});
