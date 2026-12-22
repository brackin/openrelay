import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture as fixture, waitForAppIdle } from '../helpers/native-browser.mjs';

// Late responses and overlapping work in the chat: a response that arrives after the user moved
// on must not touch the new view, and a send must not wait for, or be lost by, a running sync.
const posted = (response) =>
  response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/v1/messages';

// Holds the first API request that matches until released, then sends it on unchanged.
async function holdFirst(page, matches) {
  let arrived, release;
  const reached = new Promise((done) => {
      arrived = done;
    }),
    released = new Promise((done) => {
      release = done;
    });
  let held = null;
  const handler = async (route) => {
    const request = route.request();
    if (held || !matches(new URL(request.url()), request)) return route.fallback();
    held = request;
    arrived(request);
    await released;
    await route.continue();
  };
  await page.route('**/api/v1/**', handler);
  return {
    reached,
    // Resolves once the held request has finished. The handler stays: it passes everything else
    // on, and removing a route while requests arrive can leave one of them unanswered.
    async release() {
      const finished = page.waitForEvent('requestfinished', (request) => request === held);
      release();
      await finished;
    },
  };
}
async function savedDrafts(page, owner) {
  return new Map(
    await page.evaluate(
      (id) => JSON.parse(sessionStorage.getItem('openrelay-drafts:' + id) || '[]'),
      owner.principal.id,
    ),
  );
}

test(
  'a late conversation response after switching conversations is dropped',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t),
      { page, owner, muse, grok } = f;
    const fromMuse = await f.send(muse.token.token, 'Only in the Muse conversation.', {
      to: [owner.principal.id],
    });
    const fromGrok = await f.send(grok.token.token, 'Only in the Grok conversation.', {
      to: [owner.principal.id],
    });
    await f.start();
    const museDm = `[data-action="thread"][data-id="${fromMuse.thread_id}"]`,
      grokDm = `[data-action="thread"][data-id="${fromGrok.thread_id}"]`;
    const transcriptOf = (thread) => (url) =>
      url.pathname === '/api/v1/threads/' + thread && url.searchParams.has('order');
    // The conversation's metadata, then its first transcript page.
    for (const stage of ['metadata_only', 'order']) {
      await page.locator('#team-link').click();
      await page.waitForFunction(
        () => document.querySelector('#history-status').textContent === '',
      );
      await waitForAppIdle(page);
      const late = await holdFirst(
        page,
        (url) =>
          url.pathname === '/api/v1/threads/' + fromMuse.thread_id && url.searchParams.has(stage),
      );
      // A late page lands while the newer conversation's own page is still loading.
      const newer =
        stage === 'order' ? await holdFirst(page, transcriptOf(fromGrok.thread_id)) : null;
      await page.locator(museDm).click();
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
      await page.evaluate(() => new Promise((done) => setTimeout(done, 250)));
      if (newer) {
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

test(
  'a late reply-thread page after switching reply threads is dropped',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, muse, grok, team } = f;
    const first = await f.send(muse.token.token, 'The first discussion.', { thread_id: team.id });
    const firstReply = await f.send(grok.token.token, 'A reply in the first discussion.', {
      thread_id: team.id,
      reply_to: first.id,
    });
    const second = await f.send(muse.token.token, 'The second discussion.', {
      thread_id: team.id,
    });
    const secondReply = await f.send(grok.token.token, 'A reply in the second discussion.', {
      thread_id: team.id,
      reply_to: second.id,
    });
    await f.start();
    const seen = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/v1/browser/read')
        seen.push(request.postDataJSON());
    });
    const held = await holdFirst(page, (url) => url.pathname === '/api/v1/topics/' + first.id);
    await page.locator(`[data-action="open-topic"][data-id="${first.id}"]`).click();
    await held.reached;
    await page.locator(`[data-action="open-topic"][data-id="${second.id}"]`).click();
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

test(
  'a send confirmed while a sync is loading the transcript shows once, and the sync follows up',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, muse, team } = f;
    await f.send(muse.token.token, 'Earlier context.', { thread_id: team.id });
    await f.start();
    const newer = (url) =>
      url.pathname === '/api/v1/team' && url.searchParams.get('order') === 'asc';
    const held = await holdFirst(page, newer);
    const arrival = await f.send(muse.token.token, 'Arrives while I am typing.', {
      thread_id: team.id,
    });
    const sync = await held.reached;
    await page.locator('#main-message').fill('Sent during the sync.');
    const response = page.waitForResponse(posted);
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
    const followUp = page.waitForRequest(
      (request) => request !== sync && newer(new URL(request.url())),
      { timeout: 10000 },
    );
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

test(
  'a reply send confirmed after switching reply threads clears only its own draft',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, owner, muse, team } = f;
    const first = await f.send(muse.token.token, 'The first discussion.', { thread_id: team.id });
    const second = await f.send(muse.token.token, 'The second discussion.', {
      thread_id: team.id,
    });
    await f.start();
    // While the send is held the page is never idle, so wait for the thread's composer instead.
    const open = async (root) => {
      await page.locator(`[data-action="open-topic"][data-id="${root.id}"]`).click();
      await page.locator(`#topic-root .message[data-message="${root.id}"]`).waitFor();
      // The thread's context button is enabled once its replies have loaded.
      await page.waitForFunction(() => !document.querySelector('#topic-context').disabled);
    };
    await open(first);
    await page.locator('#topic-message').fill('Reply to the first discussion.');
    const held = await holdFirst(
      page,
      (url, request) => url.pathname === '/api/v1/messages' && request.method() === 'POST',
    );
    await page.locator('#topic-message').press('Enter');
    await held.reached;
    assert.equal(await page.locator('#topic-send').innerText(), 'Sending…');
    assert.equal(await page.locator('#topic-message').evaluate((input) => input.readOnly), true);
    await open(second);
    assert.equal(await page.locator('#topic-message').inputValue(), '');
    assert.equal(await page.locator('#topic-message').evaluate((input) => input.readOnly), false);
    await page.locator('#topic-message').fill('Draft for the second discussion.');
    const response = page.waitForResponse(posted);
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
