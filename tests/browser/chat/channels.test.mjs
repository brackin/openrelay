import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  nativeBrowserFixture,
  waitForAppIdle,
  dispatchOnline,
} from '../../helpers/native-browser.mjs';

async function open(page, title) {
  await page.waitForFunction(
    (title) =>
      document.querySelector('#main-message').placeholder === 'Message #' + title &&
      !document.querySelector('#main-message').disabled,
    title,
  );
  await waitForAppIdle(page);
}
async function create(page, name, person) {
  await page.click('#new-channel');
  await page.fill('#channel-name', name);
  if (person) {
    const member = page.locator('#channel-people input[value="' + person.id + '"]');
    await member.focus();
    await page.keyboard.press('Space');
    assert.equal(await member.isChecked(), true);
    assert.equal(await member.evaluate((input) => input.matches(':focus-visible')), true);
  }
  await page.click('#channel-submit');
  await open(page, name);
  return new URLSearchParams(new URL(page.url()).hash.slice(1)).get('thread');
}
async function send(page, body) {
  await page.fill('#main-message', body);
  await page.press('#main-message', 'Enter');
  await page.locator('#messages').getByText(body, { exact: true }).waitFor();
  await waitForAppIdle(page);
}

test('a full page of custom channels stays in the directory and Load more still reaches DMs', async (t) => {
  const { page, api, owner, muse, start, send } = await nativeBrowserFixture(t);
  const dm = await send(muse, 'Earlier DM', { to: [owner.principal.id] });
  for (let i = 0; i < 30; i++) {
    const { thread } = await api('/channels', owner.access_key, { title: 'Review ' + i });
    await send(owner, 'Channel activity', { thread_id: thread.id });
  }
  const listing = () => page.waitForResponse('**/api/v1/threads?*').then((r) => r.json());
  const first = listing();
  await start();
  assert.deepEqual((await first).items, []);
  assert.equal(await page.locator('#custom-channels button').count(), 30);

  const more = listing();
  await page.click('#more-threads');
  assert.deepEqual(
    (await more).items.map((row) => row.id),
    [dm.thread_id, 'thr_random', 'thr_team'],
  );
  await page.locator(`#dm-list [data-id="${dm.thread_id}"]`).waitFor();
  const refresh = listing();
  await send(muse, 'New Team activity');
  assert.deepEqual(
    (await refresh).items.map((row) => row.id),
    ['thr_team'],
  );
  await page.locator('#messages').getByText('New Team activity').waitFor();
  assert.equal(await page.locator('#group-list .thread-item').count(), 0);
});

test('create, invite, rename and confirm deletion without losing drafts or duplicating the channel', async (t) => {
  const f = await nativeBrowserFixture(t),
    { page, muse, grok } = f;
  page.setDefaultTimeout(8000);
  await f.start();
  assert.equal(await page.isVisible('#channel-options'), false);
  await page.fill('#main-message', 'Team draft');
  const id = await create(page, 'Research', muse.principal);
  assert.match(id, /^thr_channel_/);
  await send(page, 'Test the launch plan');
  await page.click('#channel-options');
  await page.waitForSelector('#channel-dialog');
  assert.equal(await page.locator('#channel-people .channel-person').count(), 2);
  await page.click('#channel-add');
  await page.check('#channel-people input[value="' + grok.principal.id + '"]');
  await page.click('#channel-submit');
  await page.waitForSelector('#channel-dialog', { state: 'hidden' });
  await page.click('#channel-options');
  await page.waitForSelector('#channel-dialog');
  assert.equal(await page.locator('#channel-people .channel-person').count(), 3);
  await page.click('#channel-rename');
  await page.fill('#channel-name', 'team');
  await page.click('#channel-submit');
  await page.waitForSelector('#channel-error');
  assert.match(await page.innerText('#channel-error'), /already in use/i);
  await page.fill('#channel-name', 'Launch');
  await page.click('#channel-submit');
  await open(page, 'Launch');
  const link = page.url();
  await page.reload();
  await open(page, 'Launch');
  assert.equal(await page.locator('#custom-channels button').count(), 1);
  assert.equal(await page.locator('#group-list [data-id="' + id + '"]').count(), 0);
  await page.click('#channel-options');
  await page.click('#channel-delete');
  assert.match(await page.innerText('#channel-note'), /1 message for everyone/);
  await page.click('#channel-cancel');
  assert.equal(await page.isVisible('#channel-delete'), true);
  await page.click('#channel-delete');
  await page.click('#channel-submit');
  await open(page, 'Team');
  assert.equal(await page.inputValue('#main-message'), 'Team draft');
  assert.equal(await page.locator('#custom-channels button').count(), 0);
  await page.goto(link);
  await page.reload();
  await open(page, 'Team');
  assert.equal(new URL(page.url()).hash, '');
});
test('a solo channel on a narrow screen returns to Team when deleted elsewhere', async (t) => {
  const f = await nativeBrowserFixture(t),
    { page, base, owner } = f;
  page.setDefaultTimeout(8000);
  await page.setViewportSize({ width: 320, height: 610 });
  await f.start();
  await page.click('#open-nav');
  const title = 'A'.repeat(64),
    id = await create(page, title);
  await send(page, 'Owner note');
  await page.click('#channel-options');
  await page.click('#channel-delete');
  assert.ok(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <= innerWidth &&
        document.querySelector('#channel-dialog').scrollWidth <=
          document.querySelector('#channel-dialog').clientWidth,
    ),
  );
  await page.keyboard.press('Escape');
  const { thread } = await f.api('/threads/' + id + '?metadata_only=1', owner.access_key);
  const response = await fetch(base + '/api/v1/channels/' + id, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer ' + owner.access_key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, last_message_seq: thread.last_message_seq }),
  });
  assert.equal(response.status, 200);
  await dispatchOnline(page);
  await open(page, 'Team');
  assert.equal(await page.isVisible('#channel-options'), false);
});

test('a lost create response is safe to retry and new messages invalidate a delete confirmation', async (t) => {
  const f = await nativeBrowserFixture(t),
    { page, muse } = f;
  page.setDefaultTimeout(10000);
  await f.start();
  const keys = [];
  await page.route('**/api/v1/channels', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    keys.push(route.request().headers()['idempotency-key']);
    const committed = await route.fetch();
    if (keys.length === 1) {
      assert.equal(committed.status(), 201);
      return route.abort('failed');
    }
    assert.equal(committed.status(), 200);
    if (keys.length === 2) return route.fulfill({ response: committed, json: {} });
    return route.fulfill({ response: committed });
  });
  await page.click('#new-channel');
  await page.fill('#channel-name', 'Review');
  await page.check('#channel-people input[value="' + muse.principal.id + '"]');
  await page.click('#channel-submit');
  await page.waitForSelector('#channel-error');
  await page.click('#channel-submit');
  await waitForAppIdle(page);
  assert.equal(await page.isVisible('#channel-error'), true);
  assert.equal(await page.inputValue('#channel-name'), 'Review');
  await page.click('#channel-submit');
  await open(page, 'Review');
  assert.ok(keys[0]);
  assert.deepEqual(keys, [keys[0], keys[0], keys[0]]);
  assert.equal(await page.locator('#custom-channels button').count(), 1);
  const id = new URLSearchParams(new URL(page.url()).hash.slice(1)).get('thread');
  await page.click('#channel-options');
  await page.click('#channel-delete');
  await f.send(muse, 'An update during confirmation', { thread_id: id });
  await page.click('#channel-submit');
  await page.waitForSelector('#channel-error');
  assert.match(await page.innerText('#channel-error'), /channel changed/i);
  assert.equal(await page.isVisible('#channel-submit'), false);
  await page.click('#channel-cancel');
  await page.locator('#messages').getByText('An update during confirmation').waitFor();
  assert.equal(await page.innerText('#thread-title'), 'Review');
});

test('a stale channel dialog preserves the proposed name for explicit review', async (t) => {
  const f = await nativeBrowserFixture(t);
  const { page, base } = f;
  page.setDefaultTimeout(8000);
  await f.start();
  const id = await create(page, 'Réseau');
  await page.click('#channel-options');
  await page.click('#channel-rename');
  await page.fill('#channel-name', 'Draft name');
  const second = await page.request.patch(base + '/api/v1/threads/' + id, {
    headers: { Origin: base },
    data: { title: 'Changed elsewhere' },
  });
  assert.equal(second.status(), 200);
  await page.click('#channel-submit');
  await page.locator('#channel-error').filter({ hasText: 'Changed elsewhere' }).waitFor();
  assert.equal(await page.inputValue('#channel-name'), 'Draft name');
  const metadata = await f.api('/threads/' + id + '?metadata_only=1', f.owner.access_key);
  assert.equal(metadata.thread.title, 'Changed elsewhere');
  await page.click('#channel-submit');
  await open(page, 'Draft name');
});
