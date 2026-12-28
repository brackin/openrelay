import assert from 'node:assert/strict';
import { browserTest, waitForAppIdle, topicButton } from '../../helpers/native-browser.mjs';
import { assertNoHorizontalOverflow } from '../../helpers/browser.mjs';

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
      assert.equal(await page.locator('#thread-people').isVisible(), group);
      const edges = await page
        .locator('#messages .message-text')
        .evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().left));
      assert.equal(new Set(edges).size, 1, 'all senders use the same text column');
      assert.equal(
        await page.locator('#messages .message-meta strong').nth(1).textContent(),
        'Owner',
      );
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
    await assertNoHorizontalOverflow(page);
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
    await topicButton(page, root).click();
    await page.locator(`#topic-messages .message[data-message="${reply.id}"]`).waitFor();
    assert.equal(await page.locator('#topic-panel').isVisible(), true);
  },
);
