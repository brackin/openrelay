import { holdFirst, messagePosted, savedDrafts } from '../../helpers/chat-browser.mjs';
import assert from 'node:assert/strict';
import {
  browserTest,
  waitForAppIdle,
  dispatchOnline,
  topicButton,
} from '../../helpers/native-browser.mjs';

// Late responses and overlapping work in the chat: a response that arrives after the user moved
// on must not touch the new view, and a send must not wait for, or be lost by, a running sync.

for (const stage of ['message', 'conversation'])
  browserTest(
    `a delayed task discussion ${stage} cannot change the Inbox after navigation`,
    async ({ page, base, send, owner, muse, api, signIn }) => {
      const source = await send(owner, 'Plan the launch');
      const { task } = await api('/tasks', owner.access_key, {
        title: 'Review the launch',
        thread_id: source.thread_id,
        source_message_id: source.id,
        requested_to: muse.principal.id,
      });
      await signIn();
      await page.goto(base + '/#task=' + task.id);
      const discussion = page.getByRole('button', { name: 'Original discussion' });
      await discussion.waitFor();
      await waitForAppIdle(page);
      const held = await holdFirst(page, (request) => {
        const url = new URL(request.url());
        return stage === 'message'
          ? url.pathname === '/api/v1/messages/' + source.id
          : url.pathname === '/api/v1/team' && url.searchParams.get('order') === 'desc';
      });
      await discussion.click();
      await held.reached;
      await page.locator('#inbox-link').click();
      await page.locator('#inbox-panel').waitFor();
      await held.release(stage === 'message');
      await waitForAppIdle(page);
      assert.equal(new URL(page.url()).hash, '#view=inbox');
      assert.ok(await page.locator('#workspace-error').isHidden());
      assert.ok(await page.locator('#topic-panel').evaluate((node) => node.hidden));
    },
  );

browserTest(
  'a late conversation response after switching conversations is dropped',
  { timeout: 60000 },
  async ({ page, owner, muse, grok, send, start }) => {
    const fromMuse = await send(muse, 'Only in the Muse conversation.', {
      to: [owner.principal.id],
    });
    const fromGrok = await send(grok, 'Only in the Grok conversation.', {
      to: [owner.principal.id],
    });
    await start();
    const museDm = `[data-action="thread"][data-id="${fromMuse.thread_id}"]`,
      grokDm = `[data-action="thread"][data-id="${fromGrok.thread_id}"]`;
    const transcriptOf =
      (thread, key = 'order') =>
      (request) => {
        const url = new URL(request.url());
        return url.pathname === '/api/v1/threads/' + thread && url.searchParams.has(key);
      };
    // The conversation's metadata, then its first transcript page.
    for (const stage of ['metadata_only', 'order']) {
      await page.locator('#team-link').click();
      await page.waitForFunction(
        () => document.querySelector('#history-status').textContent === '',
      );
      await waitForAppIdle(page);
      const late = await holdFirst(page, transcriptOf(fromMuse.thread_id, stage));
      // A late page lands while the newer conversation's own page is still loading.
      const newer =
        stage === 'order' ? await holdFirst(page, transcriptOf(fromGrok.thread_id)) : null;
      await page.locator(museDm).click();
      if (stage === 'metadata_only') {
        // Known DMs include metadata with the transcript. Trigger reconciliation
        // once it has opened instead of waiting for the 30-second background tick.
        await page.locator(`#messages .message[data-message="${fromMuse.id}"]`).waitFor();
        await dispatchOnline(page);
      }
      await late.reached;
      await page.locator(grokDm).click();
      if (newer) await newer.reached;
      else await page.locator(`#messages .message[data-message="${fromGrok.id}"]`).waitFor();
      const later = [];
      const record = (request) => {
        const url = new URL(request.url());
        // A conversation's metadata or transcript, not the receipts and reactions of its rows.
        if (/^\/api\/v1\/threads\/[^/]+$/.test(url.pathname)) later.push(url.pathname + url.search);
      };
      page.on('request', record);
      await late.release();
      if (newer) {
        await waitForAppIdle(page, await newer.reached);
        assert.equal(await page.locator('#messages').getAttribute('aria-busy'), 'true');
        assert.equal(await page.locator('#history-status').innerText(), 'Loading messages…');
        assert.equal(await page.locator('#more-messages').isDisabled(), true);
        await newer.release();
        await page.locator(`#messages .message[data-message="${fromGrok.id}"]`).waitFor();
      }
      await waitForAppIdle(page);
      page.off('request', record);
      assert.deepEqual(later, [], 'a late response starts no other load: ' + stage);
      assert.equal(await page.locator('#thread-title').innerText(), 'Grok Bot', stage);
      assert.equal(
        await page.locator(`#messages .message[data-message="${fromMuse.id}"]`).count(),
        0,
        stage,
      );
      assert.equal(await page.locator('#messages .message').count(), 1, stage);
      assert.equal(new URL(page.url()).hash, '#thread=' + fromGrok.thread_id, stage);
      assert.equal(await page.locator(grokDm).getAttribute('aria-pressed'), 'true', stage);
      assert.equal(await page.locator(museDm).getAttribute('aria-pressed'), 'false', stage);
      assert.equal(await page.locator('#workspace-error').isHidden(), true, stage);
    }
  },
);

browserTest(
  'a late reply-thread page after switching reply threads is dropped',
  async ({ page, muse, grok, send, start }) => {
    const first = await send(muse, 'The first discussion.');
    const firstReply = await send(grok, 'A reply in the first discussion.', {
      reply_to: first.id,
    });
    const second = await send(muse, 'The second discussion.');
    const secondReply = await send(grok, 'A reply in the second discussion.', {
      reply_to: second.id,
    });
    await start();
    const seen = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/v1/browser/read')
        seen.push(request.postDataJSON());
    });
    const held = await holdFirst(
      page,
      (request) => new URL(request.url()).pathname === '/api/v1/topics/' + first.id,
    );
    await topicButton(page, first).click();
    await held.reached;
    await topicButton(page, second).click();
    await page.locator(`#topic-messages .message[data-message="${secondReply.id}"]`).waitFor();
    await held.release();
    await waitForAppIdle(page);
    assert.equal(
      await page.locator('#topic-root .message').getAttribute('data-message'),
      second.id,
    );
    assert.equal(
      await page.locator(`#topic-messages .message[data-message="${firstReply.id}"]`).count(),
      0,
    );
    assert.equal(await page.locator('#topic-messages .message').count(), 1);
    assert.equal(await page.locator('#topic-reply-count').innerText(), '1 reply');
    assert.equal(await page.locator('#topic-history-status').innerText(), '');
    assert.equal(
      await page.locator('#messages .topic-entry.is-open').getAttribute('data-message'),
      second.id,
    );
    assert.equal(new URL(page.url()).hash, '#topic=' + second.id);
    assert.equal(await page.locator('#workspace-error').isHidden(), true);
    assert.ok(
      seen.some((body) => body.topic_id === second.id),
      'the shown thread is marked seen: ' + JSON.stringify(seen),
    );
    assert.equal(
      seen.some((body) => body.topic_id === first.id || body.message_ids?.includes(firstReply.id)),
      false,
      'the thread that was never shown stays unread: ' + JSON.stringify(seen),
    );
  },
);

browserTest(
  'a send confirmed while a sync is loading the transcript shows once, and the sync follows up',
  async ({ page, muse, send, start }) => {
    await send(muse, 'Earlier context.');
    await start();
    const newer = (request) => {
      const url = new URL(request.url());
      return (
        url.pathname === '/api/v1/browser/changes' && !!request.headers()['x-openrelay-transcript']
      );
    };
    const held = await holdFirst(page, newer);
    const arrival = await send(muse, 'Arrives while I am typing.');
    const sync = await held.reached;
    await page.locator('#main-message').fill('Sent during the sync.');
    const response = page.waitForResponse(messagePosted);
    await page.locator('#main-message').press('Enter');
    const mine = (await (await response).json()).message;
    // The confirmed send shows at once; it does not wait for the sync that is still loading.
    await page.locator(`#messages .message[data-message="${mine.id}"]`).waitFor();
    await page.waitForFunction(
      () => document.querySelector('#main-send-result').textContent === 'Message sent.',
    );
    assert.equal(await page.locator('#main-message').inputValue(), '');
    assert.equal(
      await page.locator(`#messages .message[data-message="${arrival.id}"]`).count(),
      0,
      'the held sync has not delivered the arrival yet',
    );
    // A follow-up sync starts soon after the held one ends, not after the 30-second healthy wait.
    const followUp = page.waitForRequest((request) => request !== sync && newer(request), {
      timeout: 10000,
    });
    await held.release();
    await page.locator(`#messages .message[data-message="${arrival.id}"]`).waitFor();
    await followUp;
    await waitForAppIdle(page);
    assert.equal(await page.locator(`#messages .message[data-message="${mine.id}"]`).count(), 1);
    assert.equal(await page.locator(`#messages .message[data-message="${arrival.id}"]`).count(), 1);
    assert.equal(await page.locator('#messages [data-send-key]').count(), 0);
    assert.equal(await page.locator('#workspace-error').isHidden(), true);
  },
);

browserTest(
  'a reply send confirmed after switching reply threads clears only its own draft',
  async ({ page, owner, muse, send, start }) => {
    const first = await send(muse, 'The first discussion.');
    const second = await send(muse, 'The second discussion.');
    await start();
    // While the send is held the page is never idle, so wait for the thread's composer instead.
    const open = async (root) => {
      await topicButton(page, root).click();
      await page.locator(`#topic-root .message[data-message="${root.id}"]`).waitFor();
      // The thread's context button is enabled once its replies have loaded.
      await page.waitForFunction(() => !document.querySelector('#topic-context').disabled);
    };
    await open(first);
    await page.locator('#topic-message').fill('Reply to the first discussion.');
    const held = await holdFirst(
      page,
      (request) =>
        new URL(request.url()).pathname === '/api/v1/messages' && request.method() === 'POST',
    );
    await page.locator('#topic-message').press('Enter');
    await held.reached;
    assert.equal(await page.locator('#topic-send').innerText(), 'Sending…');
    assert.equal(await page.locator('#topic-message').evaluate((input) => input.readOnly), true);
    await open(second);
    assert.equal(await page.locator('#topic-message').inputValue(), '');
    assert.equal(await page.locator('#topic-message').evaluate((input) => input.readOnly), false);
    await page.locator('#topic-message').fill('Draft for the second discussion.');
    const response = page.waitForResponse(messagePosted);
    await held.release();
    const reply = (await (await response).json()).message;
    assert.equal(reply.reply_to, first.id);
    await waitForAppIdle(page);
    assert.equal(
      await page.locator('#topic-message').inputValue(),
      'Draft for the second discussion.',
    );
    assert.equal(await page.locator('#topic-message').evaluate((input) => input.readOnly), false);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'topic-message');
    assert.equal(await page.locator('#topic-send').innerText(), 'Reply');
    assert.equal(await page.locator('#topic-send-result').textContent(), '');
    assert.equal(
      await page.locator(`#topic-messages .message[data-message="${reply.id}"]`).count(),
      0,
      'the reply belongs to the other thread',
    );
    const drafts = await savedDrafts(page, owner);
    assert.equal(drafts.get('topic:' + second.id)?.text, 'Draft for the second discussion.');
    assert.equal(drafts.has('topic:' + first.id), false, 'the sent draft is cleared');
    await open(first);
    await page.locator(`#topic-messages .message[data-message="${reply.id}"]`).waitFor();
    assert.equal(await page.locator('#topic-messages .message').count(), 1);
    assert.equal(await page.locator('#topic-message').inputValue(), '');
    assert.equal(await page.locator('#topic-send').innerText(), 'Reply');
  },
);
