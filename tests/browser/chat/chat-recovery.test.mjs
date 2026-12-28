import { seedProjectChannel } from '../../helpers/project-channel.mjs';
import assert from 'node:assert/strict';
import { holdFirst, savedDrafts } from '../../helpers/chat-browser.mjs';
import { feed, untilFeed } from '../../helpers/inbox.mjs';
import {
  signOut,
  browserTest,
  topicButton,
  waitForAppIdle,
} from '../../helpers/native-browser.mjs';

// Failures and changes made elsewhere that the chat must come back from.

const message = (page, id) => page.locator(`#messages .message[data-message="${id}"]`);

/** Closes or reopens a thread as the owner, from outside the page. */
async function setClosed(f, rootId, closed) {
  const response = await fetch(`${f.base}/api/v1/topics/${rootId}/closed`, {
    method: 'PUT',
    headers: {
      Authorization: 'Bearer ' + f.owner.access_key,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ closed }),
  });
  assert.equal(response.status, 200);
}

browserTest('long quotations, literal HTML and JSON render safely in Team', async (f) => {
  const { page } = f;
  const deep = await f.send(f.muse, '>'.repeat(16000));
  const notice = { kind: 'coordination_skill_updated', version: 3 };
  await f.send(f.owner, notice, { type: 'json' });
  const after = await f.send(f.muse, 'Latest context <img src=x onerror=alert(1)>');
  await f.start();
  await message(page, after.id).waitFor();
  assert.equal(await message(page, deep.id).locator('blockquote').count(), 8);
  assert.deepEqual(JSON.parse(await page.locator('#messages .message-code').innerText()), notice);
  const body = message(page, after.id).locator('.message-text');
  assert.equal(await body.textContent(), after.content);
  assert.equal(await body.locator('img').count(), 0);
  assert.equal(await page.locator('#workspace-error-text').textContent(), '');
});

browserTest(
  'a direct message opened by a link shows its replies even when a sync runs before its metadata',
  { timeout: 60000 },
  async (f) => {
    const { page } = f;
    const question = await f.send(f.owner, 'A question', { to: [f.muse.principal.id] });
    const answer = await f.send(f.muse, 'The answer', {
      thread_id: question.thread_id,
      reply_to: question.id,
    });
    // The conversation is older than the first page of activity.
    await page.route('**/api/v1/threads?*', async (route) => {
      const response = await route.fetch(),
        body = await response.json();
      body.items = body.items.filter((thread) => thread.id !== question.thread_id);
      await route.fulfill({ response, json: body });
    });
    await f.start();
    const metadata = await holdFirst(page, (request) =>
      request.url().includes(`/threads/${question.thread_id}?metadata_only`),
    );
    const requested = [];
    page.on('request', (request) => requested.push(new URL(request.url()).pathname));
    await page.evaluate((id) => {
      location.hash = 'thread=' + id;
      window.dispatchEvent(new Event('online'));
    }, question.thread_id);
    await metadata.reached;
    await page.waitForTimeout(500);
    await metadata.release();
    await message(page, answer.id).waitFor();
    assert.ok(!requested.some((path) => path.endsWith(question.thread_id + '/topics')));
  },
);

browserTest(
  'an edit that saves after its conversation was left shows as saved on return',
  async (f) => {
    seedProjectChannel(f.app.database);
    const { page } = f;
    const mine = await f.send(f.owner, 'Before');
    await f.start();
    await message(page, mine.id).hover();
    await message(page, mine.id).locator('.message-edit-desktop').click();
    await page.locator('.message-editor-field').fill('After');
    const save = await holdFirst(page, (request) => request.method() === 'PATCH');
    await page.locator('.message-editor-field').press('Enter');
    const held = await save.reached;
    await page.locator('#custom-channels [data-id="thr_channel_projects"]').click();
    await waitForAppIdle(page, held);
    const saved = page.waitForResponse((response) => response.request().method() === 'PATCH');
    await save.release();
    await saved;
    await waitForAppIdle(page);
    await page.locator('#team-link').click();
    await page.waitForFunction(
      (id) =>
        document.querySelector(`#messages .message[data-message="${id}"] .message-text`)
          ?.textContent === 'After',
      mine.id,
    );
    assert.equal(await page.locator('.message-editor').count(), 0);
  },
);

browserTest(
  'a reply save finishing after a same-page sign-in link leaves Team messages editable',
  async (f) => {
    const { page } = f;
    const root = await f.send(f.owner, 'A discussion');
    await f.send(f.owner, 'Before', { reply_to: root.id });
    await f.start('thread=' + f.team.id + '&topic=' + root.id);
    const row = page.locator('#topic-messages .message');
    await row.hover();
    await row.locator('.message-edit-desktop').click();
    const field = row.locator('.message-editor-field');
    await field.fill('After');
    const save = await holdFirst(page, (request) => request.method() === 'PATCH');
    await field.press('Enter');
    const held = await save.reached;
    // An empty key reopens the current session and hides the reply panel.
    await page.evaluate(() => {
      location.hash = 'key=';
    });
    await page.locator('#topic-panel').waitFor({ state: 'hidden' });
    await waitForAppIdle(page, held);
    assert.equal(await page.locator('#topic-messages .message-editor').count(), 0);
    await save.release();
    assert.equal((await held.response()).status(), 200);
    await waitForAppIdle(page);

    const parent = message(page, root.id);
    await parent.hover();
    await parent.locator('.message-edit-desktop').click();
    assert.ok(await parent.locator('.message-editor-field').isVisible());
  },
);

browserTest('an Inbox message whose conversation fails to load stays unread', async (f) => {
  const { page } = f;
  const mail = await f.send(f.muse, 'Please read me', { to: [f.owner.principal.id] });
  await f.start();
  await page.locator('#inbox-link').click();
  const item = page.locator(`.inbox-item[data-inbox-message="${mail.id}"]`);
  await item.waitFor();
  await page.route(`**/threads/${mail.thread_id}?*`, (route) =>
    route.fulfill({ status: 500, json: { error: { message: 'Down for a moment' } } }),
  );
  const marked = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes('/browser/read'))
      marked.push(request.postData());
  });
  await item.getByText('Please read me').click();
  await page.getByText('Down for a moment').first().waitFor();
  await waitForAppIdle(page);
  assert.deepEqual(marked, []);
  assert.equal((await feed(f)).unread_count, 1);
});

browserTest('a failed Inbox thread load keeps the reply unread until retry', async (f) => {
  const { page, owner, muse } = f;
  const root = await f.send(owner, 'Review window');
  const reply = await f.send(muse, 'Please confirm', {
    reply_to: root.id,
    mentions: [owner.principal.id],
  });
  await f.start();
  await page.locator('#inbox-link').click();
  const held = await holdFirst(
    page,
    (request) => new URL(request.url()).pathname === '/api/v1/topics/' + root.id,
  );
  await page.locator(`.inbox-item[data-inbox-message="${reply.id}"]`).click();
  await held.reached;
  await held.release(true);
  await waitForAppIdle(page);
  assert.equal((await feed(f)).unread_count, 1);
  const item = page.locator(`#topic-messages .message[data-message="${reply.id}"]`);
  assert.equal(await item.count(), 0);
  assert.ok(await page.locator('#retry-refresh').isVisible());
  await page.locator('#retry-refresh').click();
  await item.waitFor();
  await untilFeed(f, (snapshot) => snapshot.unread_count === 0);
});

browserTest('signing out forgets drafts even when the session has already ended', async (f) => {
  const { page } = f;
  await f.start();
  await page.locator('#main-message').fill('A private draft');
  assert.match(JSON.stringify([...(await savedDrafts(page, f.owner))]), /A private draft/);
  await page.context().clearCookies();
  await signOut(page);
  await page.locator('#auth-form').waitFor({ state: 'visible' });
  assert.doesNotMatch(
    await page.evaluate(() => JSON.stringify([sessionStorage, localStorage])),
    /A private draft/,
  );
});

browserTest(
  'a thread closed or reopened elsewhere updates the open thread and its row',
  async (f) => {
    const { page } = f;
    const root = await f.send(f.muse, 'A discussion');
    await f.send(f.grok, 'A reply', { reply_to: root.id });
    await f.start('thread=' + f.team.id + '&topic=' + root.id);
    await page.locator('#topic-composer').waitFor();
    await setClosed(f, root.id, true);
    await page.locator('#topic-closed-note').waitFor();
    assert.equal(await page.locator('#topic-composer').isHidden(), true);
    await page.locator(`#messages [data-message="${root.id}"] .reply-closed`).waitFor();
    await setClosed(f, root.id, false);
    await page.locator('#topic-composer').waitFor();
    await page
      .locator(`#messages [data-message="${root.id}"] .reply-closed`)
      .waitFor({ state: 'detached' });
    await setClosed(f, root.id, true);
    await page.locator('#topic-closed-note').waitFor();
    const reopened = page.waitForResponse(
      (r) => r.url().endsWith('/topics/' + root.id + '/closed') && r.request().method() === 'PUT',
    );
    await page.locator('#topic-reopen').click();
    const response = await reopened;
    assert.equal(response.status(), 200);
    assert.equal(response.request().headers()['if-match'], '3');
    await page.locator('#topic-composer').waitFor();
  },
);

browserTest('completing a thread does not take focus from a reader who has moved on', async (f) => {
  const { page } = f;
  const root = await f.send(f.muse, 'A discussion');
  await f.send(f.grok, 'A reply', { reply_to: root.id });
  await f.start('thread=' + f.team.id + '&topic=' + root.id);
  const close = await holdFirst(page, (request) => request.url().endsWith('/closed'));
  await page.locator('#topic-finish').click();
  await close.reached;
  await page.locator('#main-message').focus();
  await close.release();
  await page.locator('#topic-closed-note').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'main-message');
});

browserTest('a slow close only disables completion on its own thread', async (f) => {
  const { page } = f;
  const first = await f.send(f.muse, 'Complete the first topic');
  const second = await f.send(f.muse, 'Independent topic');
  await f.start('topic=' + first.id);
  const close = await holdFirst(page, (req) => req.url().endsWith('/closed'));
  await page.locator('#topic-finish').click();
  const held = await close.reached;
  try {
    assert.equal(await page.locator('#topic-finish').isDisabled(), true);
    await page.locator('#close-topic').click();
    await topicButton(page, second).click();
    await page.locator('#topic-root .message').waitFor();
    await waitForAppIdle(page, held);
    assert.equal(await page.locator('#topic-finish').isEnabled(), true);
    await page.locator('#topic-finish').click();
    await page.locator('#topic-closed-note').waitFor();
  } finally {
    await close.release();
  }
  await waitForAppIdle(page);
  assert.equal(await page.locator('#topic-closed-note').isVisible(), true);
  assert.equal(await page.locator('#topic-reopen').isEnabled(), true);
});

browserTest('a close error from before a new sign-in stays out of the new workspace', async (f) => {
  const { page } = f;
  const root = await f.send(f.muse, 'Close from the old session');
  await f.start('topic=' + root.id);
  const close = await holdFirst(page, (request) => request.url().endsWith('/closed'));
  await page.locator('#topic-finish').click();
  const held = await close.reached;
  const exchange = page.waitForResponse('**/api/v1/session');
  await page.evaluate((key) => {
    location.hash = '#access_key=' + key;
  }, f.owner.access_key);
  await exchange;
  await page.locator('#messages .message').first().waitFor();
  await waitForAppIdle(page, held);
  await close.release(true);
  await waitForAppIdle(page);
  assert.equal(await page.locator('#workspace-error').isHidden(), true);
});
