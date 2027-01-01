import assert from 'node:assert/strict';
import {
  browserTest,
  holdRequest,
  topicButton,
  trackRequests,
  waitForAppIdle,
} from '../../helpers/native-browser.mjs';

/** @param {import('playwright').Locator} locator */
const top = (locator) => locator.evaluate((element) => element.getBoundingClientRect().top);
const focused = (page) =>
  page.evaluate(() => ({
    action: document.activeElement?.getAttribute('data-action'),
    id: document.activeElement?.getAttribute('data-id'),
  }));

browserTest(
  'the owner edits their own message in place, and other pages show the change live',
  { timeout: 90000 },
  async (f) => {
    const { page } = f;
    const mine = await f.send(f.owner, 'Fares: $$ $(oops)');
    const theirs = await f.send(f.muse, 'Muse’s note');
    await f.start();
    const other = await f.browser.newPage({ viewport: { width: 1280, height: 900 } });
    trackRequests(other);
    await other.goto(f.base + '/#access_key=' + f.owner.access_key);
    await other.locator('#workspace').waitFor({ state: 'visible' });
    await waitForAppIdle(other);

    const row = page.locator(`#messages [data-message="${mine.id}"] > .message`);
    const text = row.locator('.message-text');
    assert.equal(
      await page.locator(`#messages [data-message="${theirs.id}"] .message-edit-action`).count(),
      0,
      'only your own messages can be edited',
    );
    const before = (await top(text)) - (await top(row));
    await row.hover();
    const toolbar = row.getByRole('group', { name: 'Message actions' });
    for (const name of ['Create task from message', 'Edit message']) {
      assert.equal(await toolbar.getByRole('button', { name }).count(), 1);
      assert.equal(await row.getByRole('button', { name }).count(), 1, 'only one copy is exposed');
    }
    const edit = row.locator('.message-edit-desktop');
    assert.equal(await edit.getAttribute('aria-label'), 'Edit message');
    await edit.click();
    const field = row.getByRole('textbox', { name: 'Message text' });
    await field.waitFor();
    assert.equal(await field.inputValue(), 'Fares: $$ $(oops)');
    const actions = page.locator(
      '.topic-entry:has(.message-editor) :is(.reaction-tools, .reply-count)',
    );
    assert.deepEqual(
      await actions.evaluateAll((nodes) =>
        nodes.map((node) => getComputedStyle(node).pointerEvents),
      ),
      ['none', 'none'],
      'the floating tools yield to the active editor',
    );
    assert.equal(await field.evaluate((element) => element === document.activeElement), true);
    // Its place in the row: the transcript, pinned to its end, may scroll as the row grows.
    assert.ok(
      Math.abs((await top(field)) - (await top(row)) - before) < 12,
      'the editor takes the text’s place',
    );
    assert.equal(await text.isHidden(), true);

    // Escape puts the text back and focus on Edit.
    await field.fill('Something else');
    await page.keyboard.press('Escape');
    await field.waitFor({ state: 'detached' });
    assert.equal(await text.innerText(), 'Fares: $$ $(oops)');
    assert.deepEqual(await focused(page), { action: 'edit-message', id: mine.id });

    // Enter saves; Shift+Enter adds a line.
    await page.keyboard.press('Enter');
    await field.waitFor();
    await field.fill('Fares: $120 to $180');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type('Cheapest at 9:10');
    await page.keyboard.press('Enter');
    const label = row.locator('.message-edited');
    await label.waitFor();
    assert.equal(await label.innerText(), 'edited');
    assert.match(await label.getAttribute('title'), /^Edited /);
    assert.equal(
      await row.locator('.message-text').innerText(),
      'Fares: $120 to $180\nCheapest at 9:10',
    );
    assert.equal(await row.locator('textarea').count(), 0);
    assert.deepEqual(await focused(page), { action: 'edit-message', id: mine.id });
    const saved = (await f.api('/messages/' + mine.id, f.muse.token.token)).message;
    assert.equal(saved.content, 'Fares: $120 to $180\nCheapest at 9:10');
    assert.ok(saved.edited_at);

    // The other page shows it without a reload, and so does this one for an agent's edit.
    const elsewhere = other.locator(`#messages [data-message="${mine.id}"] > .message`);
    await elsewhere.locator('.message-edited').waitFor();
    assert.equal(
      await elsewhere.locator('.message-text').innerText(),
      'Fares: $120 to $180\nCheapest at 9:10',
    );
    const agentEdit = await fetch(f.base + '/api/v1/messages/' + theirs.id, {
      method: 'PATCH',
      headers: {
        Authorization: 'Bearer ' + f.muse.token.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ content: 'Muse’s corrected note' }),
    });
    assert.equal(agentEdit.status, 200);
    const theirRow = page.locator(`#messages [data-message="${theirs.id}"] > .message`);
    await theirRow.locator('.message-edited').waitFor();
    assert.equal(await theirRow.locator('.message-text').innerText(), 'Muse’s corrected note');

    // Unchanged text closes without a request; an empty one cannot be saved.
    await row.hover();
    await row.locator('.message-edit-desktop').click();
    await field.waitFor();
    await field.fill('   ');
    assert.equal(await row.locator('.message-editor-save').isDisabled(), true);
    await row.locator('.message-editor-cancel').click();
    await field.waitFor({ state: 'detached' });
    assert.deepEqual(await focused(page), { action: 'edit-message', id: mine.id });

    // On a phone, Edit sits in the message's floating bar.
    await page.setViewportSize({ width: 390, height: 844 });
    await row.locator('.message-text').click();
    const touch = row.locator('.message-edit-touch');
    await touch.click();
    await field.waitFor();
    const save = row.locator('.message-editor-save');
    assert.ok((await save.boundingBox()).height >= 44, 'Save is tall enough to tap');
    await row.locator('.message-editor-cancel').click();
    await field.waitFor({ state: 'detached' });
    assert.deepEqual(await focused(page), { action: 'edit-message-touch', id: mine.id });
    await other.close();
  },
);

async function openEdit(f) {
  const message = await f.send(f.owner, 'Original notes.');
  await f.start();
  const row = f.page.locator(`#messages [data-message="${message.id}"] > .message`);
  await row.hover();
  await row.locator('.message-edit-desktop').click();
  const field = row.getByRole('textbox', { name: 'Message text' });
  await field.fill('My local draft');
  return { message, row, field };
}

async function editIn(page, message, pane = '#messages') {
  const row = page.locator(pane + ' .message[data-message="' + message.id + '"]');
  await row.hover();
  await row.locator('.message-edit-desktop').click();
  const field = row.locator('.message-editor-field');
  await field.waitFor();
  return field;
}

async function switchTo(page, message, pending) {
  await page.evaluate((id) => {
    location.hash = 'thread=' + id;
  }, message.thread_id);
  await page.locator('#messages .message[data-message="' + message.id + '"]').waitFor();
  await waitForAppIdle(page, pending);
}

browserTest(
  'closing a topic frees Edit and preserves its draft and original version',
  async (f) => {
    const { page } = f;
    const root = await f.send(f.muse, 'Source');
    const reply = await f.send(f.owner, 'Reply', { reply_to: root.id });
    const other = await f.send(f.owner, 'Another post');
    await f.start();
    await topicButton(page, root).click();
    const field = await editIn(page, reply, '#topic-messages');
    await field.fill('Unsaved version');
    await page.click('#close-topic');
    await field.waitFor({ state: 'detached' });
    await (await editIn(page, other)).press('Escape');
    await editElsewhere(f, reply, 'Change in another tab');
    await topicButton(page, root).click();
    await editIn(page, reply, '#topic-messages');
    assert.equal(await field.inputValue(), 'Unsaved version');
    const response = page.waitForResponse((r) => r.request().method() === 'PATCH');
    await field.press('Enter');
    assert.equal((await response).status(), 409);
    await page.locator('#topic-messages .message-editor-error').waitFor();
    assert.equal(await field.inputValue(), 'Unsaved version');
    await field.press('Escape');
    assert.match(await page.innerText('#topic-messages'), /Change in another tab/);
  },
);

browserTest(
  'a save finishing in a different chat cannot close or refocus the active editor',
  async (f, t) => {
    const { page } = f;
    const dm = await f.send(f.owner, 'Private', { to: [f.muse.principal.id] });
    const { message, field, row } = await openEdit(f);
    const hold = await holdRequest(page, '**/api/v1/messages/' + message.id);
    t.after(hold.release);
    await field.press('Enter');
    await switchTo(page, dm, await hold.requested);
    const active = await editIn(page, dm);
    await active.fill('Second draft');
    hold.release();
    await waitForAppIdle(page);
    assert.equal(await active.inputValue(), 'Second draft');
    assert.equal(await active.evaluate((node) => node === document.activeElement), true);
    await active.press('Escape');
    await switchTo(page, message);
    assert.equal(await page.locator('#messages .message-editor-field').count(), 0);
    assert.equal(await row.locator('.message-text').innerText(), 'My local draft');
  },
);

// A second client saves as the same author, without touching the browser's network routes.
async function editElsewhere(f, message, content) {
  const response = await fetch(f.base + '/api/v1/messages/' + message.id, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer ' + f.owner.access_key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  });
  assert.equal(response.status, 200);
}

const observed = (page, content) =>
  page.waitForResponse(
    async (response) =>
      new URL(response.url()).pathname === '/api/v1/browser/edits' &&
      (await response.json()).items.some((edit) => edit.content === content),
  );

browserTest('a live edit cannot silently advance the version behind an open editor', async (f) => {
  const { page } = f;
  const { message, field, row } = await openEdit(f);
  const arrived = observed(page, 'Saved elsewhere');
  await editElsewhere(f, message, 'Saved elsewhere');
  await arrived;
  await waitForAppIdle(page);
  const save = page.waitForResponse((response) => response.request().method() === 'PATCH');
  await field.press('Enter');
  const response = await save;
  assert.equal(response.request().headers()['if-match'], '0');
  assert.equal(response.status(), 409);
  await row.locator('.message-editor-error').waitFor();
  assert.equal(await field.inputValue(), 'My local draft');
  assert.equal(
    (await f.api('/messages/' + message.id, f.owner.access_key)).message.content,
    'Saved elsewhere',
  );
  await field.press('Escape');
  assert.equal(await row.locator('.message-text').innerText(), 'Saved elsewhere');
});

browserTest('a late edit receipt cannot roll back a newer live edit', async (f, t) => {
  const { page } = f;
  const { message, row, field } = await openEdit(f);
  const hold = await holdRequest(page, '**/api/v1/messages/' + message.id, { afterFetch: true });
  t.after(hold.release);
  const pending = page.waitForRequest((req) => req.method() === 'PATCH');
  await field.press('Enter');
  assert.equal((await hold.requested).status(), 200);
  const arrived = observed(page, 'A later revision');
  await editElsewhere(f, message, 'A later revision');
  await arrived;
  await waitForAppIdle(page, await pending);
  hold.release();
  await field.waitFor({ state: 'detached' });
  await waitForAppIdle(page);
  assert.equal(await row.locator('.message-text').innerText(), 'A later revision');
});

browserTest(
  'an edit arriving while an older edit page is in flight is still fetched',
  async (f, t) => {
    const { page } = f;
    const message = await f.send(f.owner, 'Original notes.');
    await f.start();
    const hold = await holdRequest(page, '**/api/v1/browser/edits?*', { afterFetch: true });
    t.after(hold.release);
    const pending = page.waitForRequest('**/api/v1/browser/edits?*');
    await editElsewhere(f, message, 'First edit');
    assert.equal((await hold.requested).status(), 200);
    const arrived = page.waitForResponse(
      async (response) =>
        new URL(response.url()).pathname === '/api/v1/browser/changes' &&
        (await response.json()).edits === '2',
    );
    await editElsewhere(f, message, 'Latest edit');
    await arrived;
    await waitForAppIdle(page, await pending);
    hold.release();
    const text = page.locator(`#messages [data-message="${message.id}"] .message-text`);
    await waitForAppIdle(page);
    assert.equal(await text.innerText(), 'Latest edit');
  },
);

browserTest(
  'retrying a committed edit reuses its key and verifies the current saved text',
  async (f) => {
    const { page } = f;
    const dm = await f.send(f.owner, 'Private', { to: [f.muse.principal.id] });
    const other = await f.send(f.owner, 'Another post');
    const { message, row, field } = await openEdit(f);
    const keys = [];
    await page.route('**/api/v1/messages/' + message.id, async (route) => {
      const req = route.request();
      if (req.method() !== 'PATCH') return route.continue();
      keys.push(req.headers()['idempotency-key']);
      if (keys.length > 1) return route.continue();
      assert.equal((await route.fetch()).status(), 200);
      return route.abort('failed');
    });
    await field.press('Enter');
    await row.locator('.message-editor-error').waitFor();
    assert.equal(await field.inputValue(), 'My local draft');
    await switchTo(page, dm);
    await (await editIn(page, dm)).press('Escape');
    await switchTo(page, message);
    const next = await editIn(page, other);
    assert.equal(await page.locator('#messages .message-editor-field').count(), 1);
    await next.press('Escape');
    await editIn(page, message);
    assert.equal(await field.inputValue(), 'My local draft');
    const retry = page.waitForResponse((response) => response.request().method() === 'PATCH');
    await field.press('Enter');
    await retry;
    assert.ok(keys[0]);
    assert.deepEqual(keys, [keys[0], keys[0]]);
    await field.waitFor({ state: 'detached' });
    assert.equal(await row.locator('.message-text').innerText(), 'My local draft');
    assert.equal(
      f.app.database
        .prepare('SELECT count(*) n FROM message_edits WHERE message_id=?')
        .get(message.id).n,
      1,
    );
  },
);

browserTest(
  'a response for another edit keeps the proposed text available to review',
  async (f) => {
    const { page } = f;
    const { message, row, field } = await openEdit(f);
    await page.route('**/api/v1/messages/' + message.id, async (route) => {
      if (route.request().method() !== 'PATCH') return route.continue();
      const response = await route.fetch();
      const result = await response.json();
      result.message.id = 'msg_elsewhere';
      return route.fulfill({ response, json: result });
    });
    await field.press('Enter');
    await waitForAppIdle(page);
    assert.equal(await field.count(), 1);
    assert.equal(await field.inputValue(), 'My local draft');
    assert.equal(await row.locator('.message-editor-error').isVisible(), true);
  },
);

for (const prefix of ['main', 'topic'])
  browserTest(
    'a late ' + prefix + ' send receipt preserves a newer edit and live thread activity',
    async (f, t) => {
      const { page } = f;
      const root = await f.send(f.muse, 'Earlier topic');
      await f.start();
      if (prefix === 'topic') {
        await page.locator('[data-action="open-topic"][data-id="' + root.id + '"]').click();
        await page.locator('#topic-root .message').first().waitFor({ timeout: 5000 });
      }
      await waitForAppIdle(page);
      const scope = prefix === 'main' ? '#messages' : '#topic-messages';
      const field = page.locator('#' + prefix + '-message');
      const hold = await holdRequest(page, '**/api/v1/messages', { afterFetch: true });
      t.after(hold.release);
      const posted = page.waitForRequest(
        (req) => req.method() === 'POST' && new URL(req.url()).pathname === '/api/v1/messages',
      );
      await field.fill('Original text');
      await field.press('Enter');
      const { message } = await (await hold.requested).json();
      const row = page.locator(scope + ' [data-message="' + message.id + '"]').first();
      const text = row.locator('.message-text');
      await text.waitFor({ timeout: 5000 });
      const edited = 'Already corrected elsewhere';
      await editElsewhere(f, message, edited);
      await text.filter({ hasText: edited }).waitFor({ timeout: 5000 });
      if (prefix === 'main') {
        await f.send(f.muse, 'Already replied', { reply_to: message.id });
        await row.locator('.reply-count-label', { hasText: '1 reply' }).waitFor({ timeout: 5000 });
      }
      await waitForAppIdle(page, await posted);
      hold.release();
      await page.waitForFunction(
        (prefix) => !document.querySelector('#' + prefix + '-message').value,
        prefix,
      );
      await waitForAppIdle(page);
      assert.equal(await text.innerText(), edited);
      if (prefix === 'main')
        assert.equal(await row.locator('.reply-count-label').innerText(), '1 reply');
    },
  );

browserTest('edits to a thread and its replies survive a delayed first page', async (f, t) => {
  const { page } = f;
  const root = await f.send(f.owner, 'Old topic');
  const reply = await f.send(f.owner, 'Old reply', { reply_to: root.id });
  await f.start();
  const path = '/api/v1/topics/' + root.id;
  const hold = await holdRequest(page, '**' + path + '?*', { afterFetch: true });
  t.after(hold.release);
  const first = page.waitForRequest((req) => new URL(req.url()).pathname === path);
  await page.locator('[data-action="open-topic"][data-id="' + root.id + '"]').click();
  await hold.requested;
  const arrived = observed(page, 'New reply');
  await editElsewhere(f, root, 'New topic');
  await editElsewhere(f, reply, 'New reply');
  await arrived;
  await page.locator('#messages .message-text', { hasText: 'New topic' }).waitFor();
  await waitForAppIdle(page, await first);
  hold.release();
  await page.locator('#topic-messages .message-text').first().waitFor();
  await waitForAppIdle(page);
  assert.equal(await page.locator('#topic-root .message-text').first().innerText(), 'New topic');
  assert.equal(
    await page.locator('#topic-messages .message-text').first().innerText(),
    'New reply',
  );
});
