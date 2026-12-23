import assert from 'node:assert/strict';
import { browserTest, waitForAppIdle } from '../../helpers/native-browser.mjs';

const displayed = (page) =>
  page
    .locator('#messages .message[data-message]')
    .evaluateAll((items) => items.map((item) => item.dataset.message));
async function enter(page) {
  const response = page.waitForResponse(
    (value) =>
      new URL(value.url()).pathname === '/api/v1/messages' && value.request().method() === 'POST',
  );
  await page.locator('#main-message').press('Enter');
  const result = await response;
  assert.ok(result.ok());
  await page.waitForFunction(() => document.querySelector('#main-message').value === '');
  return { ...(await result.json()), request: result.request() };
}

for (const group of [false, true])
  browserTest(
    `${group ? 'Legacy multi-member DM' : 'DM'} displays all replies inline and receives new messages without a side thread`,
    { timeout: 45000 },
    async (f) => {
      const { page, owner, muse, grok } = f;
      const root = await f.send(muse, 'The original conversation', {
        to: [owner.principal.id, ...(group ? [grok.principal.id] : [])],
      });
      // Current multi-recipient sends create groups; keep compatibility with older
      // stored direct conversations that already contain more than two members.
      if (group)
        f.app.database.prepare("UPDATE threads SET kind='direct' WHERE id=?").run(root.thread_id);
      const first = await f.send(owner, 'An old reply', {
        thread_id: root.thread_id,
        reply_to: root.id,
      });
      const nested = await f.send(muse, 'A legacy nested reply', {
        thread_id: root.thread_id,
        reply_to: first.id,
      });
      const original = f.app.database
        .prepare('SELECT id,reply_to,topic_root_id FROM messages ORDER BY seq')
        .all();
      const paths = [];
      page.on('request', (request) => paths.push(new URL(request.url()).pathname));
      await f.start('thread=' + root.thread_id);
      assert.deepEqual(await displayed(page), [root.id, first.id, nested.id]);
      assert.equal(await page.locator('#topic-panel').isHidden(), true);
      assert.equal(
        await page.locator('#messages .topic-actions,#messages [data-action="open-topic"]').count(),
        0,
      );
      await page
        .locator(`#messages .message[data-message="${root.id}"] .message-text`)
        .evaluate((element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          const selection = getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
        });
      const live = await f.send(muse, 'A new agent reply lands inline', {
        thread_id: root.thread_id,
        reply_to: nested.id,
      });
      await page
        .locator(`#messages .message[data-message="${live.id}"]`)
        .waitFor({ timeout: 7000 });
      assert.equal(
        await page.evaluate(() => getSelection().toString()),
        'The original conversation',
      );
      await page.evaluate(() => getSelection().removeAllRanges());
      await page.locator('#main-message').fill('My new message');
      const sent = await enter(page);
      assert.equal(sent.message.reply_to, undefined);
      assert.equal(sent.message.topic_root_id, undefined);
      await page.locator(`#messages .message[data-message="${sent.message.id}"]`).waitFor();
      await page.evaluate(
        ({ thread, message }) => {
          location.hash = new URLSearchParams({ thread, topic: message });
        },
        { thread: root.thread_id, message: nested.id },
      );
      await page.locator(`#messages .message[data-message="${nested.id}"].is-targeted`).waitFor();
      assert.equal(await page.locator('#topic-panel').isHidden(), true);
      assert.equal(
        new URLSearchParams(await page.evaluate(() => location.hash.slice(1))).has('topic'),
        false,
      );
      assert.equal(
        paths.some(
          (path) => path.includes('/topics/') || path === '/threads/' + root.thread_id + '/topics',
        ),
        false,
        'DMs never request topic bodies or root-only status',
      );
      const retained = f.app.database
        .prepare('SELECT id,reply_to,topic_root_id FROM messages WHERE seq<=? ORDER BY seq')
        .all(nested.seq);
      assert.deepEqual(retained, original);
      assert.equal(
        (await f.status(root)).readers.length,
        0,
        'human viewing does not create agent read receipts',
      );
    },
  );

for (const listed of [true, false])
  browserTest(
    `opening a ${listed ? 'listed' : 'paged-off'} DM link only requests missing details`,
    { timeout: 45000 },
    async ({ page, owner, muse, send, api, base }) => {
      const root = await send(muse, 'Private conversation', {
        to: [owner.principal.id],
      });
      const linked = await send(owner, 'Linked reply', {
        thread_id: root.thread_id,
        reply_to: root.id,
      });
      if (!listed) {
        for (let i = 0; i < 31; i++) {
          const { thread } = await api('/threads', owner.access_key, {
            kind: 'group',
            title: 'Other group ' + i,
            members: [muse.principal.id],
          });
          await send(owner, 'Newer activity', { thread_id: thread.id });
        }
      }
      const history = [];
      let lookups = 0;
      page.on('request', (request) => {
        const url = new URL(request.url());
        if (url.pathname === '/api/v1/threads/' + root.thread_id) {
          if (url.searchParams.has('metadata_only')) history.push('metadata');
          if (url.searchParams.get('order') === 'desc' && url.searchParams.get('after') === '0')
            history.push('page');
        }
        if (url.pathname === '/api/v1/messages/' + linked.id) lookups++;
      });
      await page.goto(
        base +
          '/#' +
          new URLSearchParams({
            access_key: owner.access_key,
            thread: root.thread_id,
            message: linked.id,
          }),
      );
      await page.locator(`#messages .message[data-message="${linked.id}"].is-targeted`).waitFor();
      await waitForAppIdle(page);
      assert.deepEqual(history, listed ? ['page'] : ['metadata', 'page']);
      assert.equal(lookups, 0, 'the authorized history already contains this reply');
      assert.deepEqual(await displayed(page), [root.id, linked.id]);
      assert.equal(await page.locator('#topic-panel').isHidden(), true);
      assert.equal(await page.locator('#main-message').isVisible(), true);
      assert.equal(await page.locator('#workspace-error').isHidden(), true);
    },
  );

browserTest(
  'DM history paginates without gaps and older notification links open the exact inline message on mobile',
  { timeout: 45000 },
  async ({ page, owner, muse, send, start }) => {
    const root = await send(muse, 'Beginning of a long DM', {
        to: [owner.principal.id],
      }),
      messages = [root];
    for (let index = 1; index <= 65; index++)
      messages.push(
        await send(muse, 'DM message ' + index, {
          thread_id: root.thread_id,
          ...(index % 3 ? { reply_to: messages[index - 1].id } : {}),
        }),
      );
    await start('thread=' + root.thread_id);
    assert.deepEqual(
      await displayed(page),
      messages.slice(-30).map((message) => message.id),
    );
    await page.locator('#more-messages').click();
    await page.waitForFunction(
      () => document.querySelectorAll('#messages .message[data-message]').length === 60,
    );
    assert.deepEqual(
      await displayed(page),
      messages.slice(-60).map((message) => message.id),
    );
    const target = messages[2];
    const lookup = page.waitForRequest(
      (request) => new URL(request.url()).pathname === '/api/v1/messages/' + target.id,
    );
    await page.evaluate(
      ({ thread, message }) => {
        location.hash = new URLSearchParams({ thread, message });
      },
      { thread: root.thread_id, message: target.id },
    );
    await page.locator(`#messages .message[data-message="${target.id}"].is-targeted`).waitFor();
    await lookup;
    assert.deepEqual(
      await displayed(page),
      messages.map((message) => message.id),
      'deep linking extends one contiguous window instead of hiding a gap',
    );
    assert.equal(await page.locator('#topic-panel').isHidden(), true);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.equal(await page.locator('#main-message').isVisible(), true);
    await page.locator('#main-message').click();
    await page.waitForFunction(
      async (id) =>
        !(
          await (await fetch('/api/v1/browser/unread?message_ids=' + id)).json()
        ).unread_message_ids.includes(id),
      target.id,
    );
    const row = page.locator(`#messages .message[data-message="${target.id}"]`);
    assert.equal(await row.getAttribute('tabindex'), '-1');
  },
);

browserTest(
  'private group conversations keep their reply threads',
  { timeout: 45000 },
  async ({ page, owner, muse, grok, send, start }) => {
    const root = await send(muse, 'A shared group discussion', {
      to: [owner.principal.id, grok.principal.id],
    });
    const reply = await send(grok, 'A group reply', {
      thread_id: root.thread_id,
      reply_to: root.id,
    });
    await start('thread=' + root.thread_id);
    assert.deepEqual(await displayed(page), [root.id]);
    await page.locator(`[data-action="open-topic"][data-id="${root.id}"]`).click();
    await page.locator(`#topic-messages .message[data-message="${reply.id}"]`).waitFor();
    assert.equal(await page.locator('#topic-panel').isVisible(), true);
  },
);

browserTest(
  'legacy DM drafts are recoverable and uncertain replies keep their exact retry while new messages stay flat',
  { timeout: 45000 },
  async ({ page, owner, muse, send, base, start, app }) => {
    const root = await send(muse, 'First DM topic', { to: [owner.principal.id] });
    const other = await send(muse, 'Another DM topic', { thread_id: root.thread_id });
    const data = {
        thread_id: root.thread_id,
        type: 'text',
        content: 'Committed legacy reply',
        reply_to: other.id,
        mentions: [muse.principal.id],
      },
      key = 'direct-draft-exact-retry';
    const committed = await fetch(base + '/api/v1/messages', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + owner.access_key,
        'Content-Type': 'application/json',
        'Idempotency-Key': key,
      },
      body: JSON.stringify(data),
    });
    const saved = (await committed.json()).message;
    await start('thread=' + root.thread_id);
    await page.evaluate(
      ({ identity, root, other, attempt }) => {
        sessionStorage.setItem(
          'openrelay-drafts:' + identity,
          JSON.stringify([
            ['topic:msg_channel:root', { text: 'Parked', targets: [] }],
            ['topic:msg_channel:msg_reply', { text: 'Earlier reply', targets: [] }],
            ['topic:msg_channel', { text: 'Reply', targets: [], anchor: { id: 'msg_reply' } }],
            ['topic:' + root.id, { text: 'Keep this unsent draft', targets: [], attempt: null }],
            [
              'topic:' + other.id,
              { text: attempt.data.content, targets: attempt.data.mentions, attempt },
            ],
          ]),
        );
      },
      { identity: owner.principal.id, root, other, attempt: { key, data } },
    );
    const lookups = [];
    page.on('request', (r) => {
      if (r.url().includes('/messages/msg_channel')) lookups.push(r.url());
    });
    await page.reload();
    await page.waitForFunction(
      () => document.querySelector('#main-message').value === 'Keep this unsent draft',
    );
    assert.deepEqual(lookups, [], 'DM recovery skips parked and anchored channel replies');
    await page.locator('#direct-saved-draft').selectOption('topic:' + other.id);
    await page.locator('.direct-drafts button').click();
    assert.equal(await page.locator('#main-message').inputValue(), data.content);
    assert.equal(await page.locator('#main-message').getAttribute('readonly'), '');
    const retry = await enter(page);
    assert.deepEqual(retry.request.postDataJSON(), data);
    assert.equal(retry.request.headers()['idempotency-key'], key);
    assert.equal(retry.replayed, true);
    assert.equal(retry.message.id, saved.id);
    assert.equal(
      await page.locator('.direct-drafts button').isEnabled(),
      true,
      'the next draft is available as soon as a replay finishes',
    );
    assert.equal(await page.locator(`#messages .message[data-message="${saved.id}"]`).count(), 1);
    await page.locator('.direct-drafts button').click();
    assert.equal(
      await page.locator('#main-message').inputValue(),
      'Keep this unsent draft',
      'switching drafts never overwrites the previous unsent message',
    );
    const fresh = await enter(page);
    assert.equal(fresh.message.reply_to, undefined);
    assert.equal(await page.locator('.direct-drafts').isHidden(), true);
    await waitForAppIdle(page);
    assert.equal(
      app.database.prepare('SELECT reply_to FROM messages WHERE id=?').get(saved.id).reply_to,
      other.id,
    );
  },
);
