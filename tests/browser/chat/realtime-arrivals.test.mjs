import assert from 'node:assert/strict';
import {
  browserTest,
  holdRequest,
  waitForAppIdle,
  dispatchOnline,
} from '../../helpers/native-browser.mjs';

const row = (page, message, scope = '#messages') =>
  page.locator(`${scope} .message[data-message="${message.id}"]`);
const conversation = (page, id) => page.locator(`#dm-list [data-action="thread"][data-id="${id}"]`);

async function holdNext(page, pathname) {
  let release,
    entered,
    first = true;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const requested = new Promise((resolve) => {
    entered = resolve;
  });
  await page.route(
    (url) => (typeof pathname === 'function' ? pathname(url) : url.pathname === pathname),
    async (route) => {
      if (!first) return route.continue();
      first = false;
      const response = await route.fetch();
      entered();
      await held;
      await route.fulfill({ response });
    },
  );
  return { requested, release };
}

browserTest(
  'a first DM appears live without navigating away or losing the channel draft',
  async ({ page, owner, muse, grok, send, start }) => {
    const root = await send(grok, 'Current channel conversation');
    await start();
    await page.locator('#main-message').fill('Keep my channel draft');
    const direct = await send(muse, 'The first message in a new conversation', {
      to: [owner.principal.id],
    });
    await conversation(page, direct.thread_id).waitFor({ timeout: 5000 });
    assert.match(
      await conversation(page, direct.thread_id).getAttribute('title'),
      /The first message in a new conversation/,
    );
    assert.equal(await page.locator('#thread-title').innerText(), 'Team');
    assert.equal(await row(page, root).count(), 1);
    assert.equal(await page.locator('#main-message').inputValue(), 'Keep my channel draft');
    await conversation(page, direct.thread_id).click();
    await row(page, direct).waitFor();
    await page.locator('#main-message').fill('A separate DM draft');
    const next = await send(muse, 'A second live DM', {
      thread_id: direct.thread_id,
    });
    await row(page, next).waitFor({ timeout: 5000 });
    assert.equal(await page.locator('#main-message').inputValue(), 'A separate DM draft');
    assert.equal(await page.locator('#topic-panel').isHidden(), true);
    await page.locator('#team-link').click();
    await row(page, root).waitFor();
    assert.equal(await page.locator('#main-message').inputValue(), 'Keep my channel draft');
  },
);

browserTest(
  'a slow sidebar discovery does not hold back replies in the open thread',
  async ({ page, owner, muse, grok, send, start }) => {
    const root = await send(muse, 'An open discussion');
    await send(grok, 'Already in the discussion', {
      reply_to: root.id,
    });
    await start('topic=' + root.id);
    await page.locator('#main-message').fill('Channel draft');
    await page.locator('#topic-message').fill('Thread draft');
    const summary = await holdNext(page, '/api/v1/threads');
    try {
      const direct = await send(muse, 'A newly discovered DM', {
        to: [owner.principal.id],
      });
      await summary.requested;
      const reply = await send(grok, 'The thread remains live while its sidebar is slow', {
        reply_to: root.id,
      });
      await row(page, reply, '#topic-messages').waitFor({ timeout: 5000 });
      assert.equal(await page.locator('#main-message').inputValue(), 'Channel draft');
      assert.equal(await page.locator('#topic-message').inputValue(), 'Thread draft');
      summary.release();
      await conversation(page, direct.thread_id).waitFor();
      assert.equal(await row(page, reply, '#topic-messages').count(), 1);
    } finally {
      summary.release();
    }
  },
);

browserTest(
  'slow read receipts never block incoming messages or new conversations',
  async ({ page, owner, muse, grok, team, send, start }) => {
    await send(muse, 'Existing channel context');
    await start();
    await page.locator('#main-message').fill('Still composing');
    const receipts = await holdNext(page, '/api/v1/threads/' + team.id + '/receipts');
    try {
      const first = await send(muse, 'First incoming message');
      await row(page, first).waitFor({ timeout: 5000 });
      await receipts.requested;
      const second = await send(grok, 'Arrives while the receipt request is held');
      await row(page, second).waitFor({ timeout: 5000 });
      const direct = await send(muse, 'A new DM while read receipts are slow', {
        to: [owner.principal.id],
      });
      await conversation(page, direct.thread_id).waitFor({ timeout: 5000 });
      assert.equal(await page.locator('#main-message').inputValue(), 'Still composing');
      receipts.release();
      await waitForAppIdle(page);
      assert.equal(await row(page, first).count(), 1);
      assert.equal(await row(page, second).count(), 1);
    } finally {
      receipts.release();
    }
  },
);

browserTest(
  'a live reply arrives with the change counters and needs no history requests',
  async ({ page, start, send, muse }) => {
    const root = await send(muse, 'Current conversation');
    await start('topic=' + root.id);
    await page.locator('#topic-root').waitFor();
    await waitForAppIdle(page);
    const calls = [];
    page.on('request', (request) => calls.push(new URL(request.url()).pathname));
    await page.evaluate(() => performance.clearMeasures('openrelay.sync-to-paint'));
    const reply = await send(muse, 'Fast reply', { reply_to: root.id });
    await row(page, reply, '#topic-messages').waitFor({ timeout: 5000 });
    await page.waitForFunction(
      () => performance.getEntriesByName('openrelay.sync-to-paint', 'measure').length === 1,
    );
    await waitForAppIdle(page);
    assert.ok(calls.includes('/api/v1/browser/changes'));
    assert.equal(calls.includes('/api/v1/team'), false);
    assert.equal(calls.includes('/api/v1/topics/' + root.id), false);
    assert.equal(await row(page, reply, '#topic-messages').count(), 1);
  },
);

browserTest(
  'the previous conversation’s combined response cannot land in another conversation',
  async ({ page, owner, start, send, muse }) => {
    const direct = await send(muse, 'Different chat', { to: [owner.principal.id] });
    await start();
    const held = await holdNext(page, '/api/v1/browser/changes');
    const arrival = await send(muse, 'Team only');
    try {
      await held.requested;
      await conversation(page, direct.thread_id).click();
      await row(page, direct).waitFor();
    } finally {
      held.release();
    }
    await waitForAppIdle(page);
    assert.equal(await row(page, arrival).count(), 0);
    await page.locator('#team-link').click();
    await row(page, arrival).waitFor();
    assert.equal(await row(page, arrival).count(), 1);
  },
);

browserTest(
  'a burst continues the page in the snapshot without replaying its rows',
  async ({ page, start, send, muse }) => {
    await start();
    const held = await holdRequest(page, '**/api/v1/browser/changes');
    const cursors = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.pathname === '/api/v1/team') cursors.push(url.searchParams.get('after'));
    });
    const arrivals = [];
    try {
      arrivals.push(await send(muse, 'First of the burst'));
      await held.requested;
      for (let i = 1; i < 31; i++) arrivals.push(await send(muse, 'Burst ' + i));
    } finally {
      held.release();
    }
    await row(page, arrivals.at(-1)).waitFor();
    await waitForAppIdle(page);
    assert.deepEqual(cursors, [String(arrivals[29].seq)]);
    const seen = await page
      .locator('#messages .message[data-message]')
      .evaluateAll((rows) => rows.map((row) => row.dataset.message));
    assert.deepEqual(
      seen,
      arrivals.map((item) => item.id),
    );
  },
);

for (const [drop, stalledRead] of [
  ['offline', 'snapshot'],
  ['stream', 'snapshot'],
  ['stream', 'history'],
])
  browserTest(
    `chat recovers from a stalled ${stalledRead} without repeating a send (${drop})`,
    { timeout: 30000 },
    async ({ page, app, start, send, muse }) => {
      let stream,
        blocked = false,
        snapshots = 0,
        posts = 0;
      const stalled = Promise.withResolvers();
      // Exercise the standalone history fallback on a server that ignores the hint.
      if (stalledRead === 'history')
        await page.route('**/api/v1/browser/changes', (route) => {
          const headers = { ...route.request().headers() };
          delete headers['x-openrelay-transcript'];
          return route.continue({ headers });
        });
      app.server.prependListener('request', (request, response) => {
        if (request.url.startsWith('/api/v1/browser/events?')) stream = response;
        if (!posts) return;
        const snapshot = request.url === '/api/v1/browser/changes';
        if (snapshot) snapshots++;
        const target =
          stalledRead === 'snapshot' ? snapshot : request.url.startsWith('/api/v1/team?order=asc');
        if (blocked || !target) return;
        blocked = true;
        // Leave the original HTTP connection open even after the stream goes away.
        response.end = () => response;
        stalled.resolve();
      });
      await start();
      page.on('request', (request) => {
        if (request.url().endsWith('/api/v1/messages') && request.method() === 'POST') posts++;
      });
      const write = await holdRequest(page, '**/api/v1/messages', { afterFetch: true });
      try {
        await page.locator('#main-message').fill('Awaiting confirmation');
        await page.locator('#main-message').press('Enter');
        await write.requested;
        await stalled.promise;
        if (drop === 'offline') {
          await page.context().setOffline(true);
          await page.waitForFunction(() => !navigator.onLine);
        } else stream.socket.destroy();
        const arrival = await send(muse, 'Sent during the interruption');
        if (drop === 'offline') await page.context().setOffline(false);
        await row(page, arrival).waitFor({ timeout: 6000 });
        assert.equal(await page.locator('#main-send').isDisabled(), true);
        assert.ok(snapshots >= 2 && snapshots <= 4, `snapshot count: ${snapshots}`);
      } finally {
        write.release();
      }
      await waitForAppIdle(page);
      assert.equal(posts, 1);
      assert.equal(await page.locator('#main-message').inputValue(), '');
      // The offline notice stays visible for at least four seconds.
      await page.locator('#workspace-error').waitFor({ state: 'hidden', timeout: 6000 });
    },
  );

browserTest(
  'reconnecting catches up channel, thread and new DM arrivals without reloading',
  async ({ page, owner, muse, grok, send, start }) => {
    const root = await send(muse, 'Discussion before disconnect');
    await send(grok, 'Existing reply', { reply_to: root.id });
    await start('topic=' + root.id);
    await page.locator('#main-message').fill('Offline channel draft');
    await page.locator('#topic-message').fill('Offline thread draft');
    await page.context().setOffline(true);
    await page.waitForFunction(() => navigator.onLine === false);
    const channel = await send(muse, 'Sent while the browser was offline');
    const reply = await send(grok, 'Reply sent during disconnect', {
      reply_to: root.id,
    });
    const direct = await send(muse, 'A DM created during disconnect', {
      to: [owner.principal.id],
    });
    await page.context().setOffline(false);
    await row(page, channel).waitFor({ timeout: 5000 });
    await row(page, reply, '#topic-messages').waitFor({ timeout: 5000 });
    await conversation(page, direct.thread_id).waitFor({ timeout: 5000 });
    await waitForAppIdle(page);
    assert.equal(await row(page, channel).count(), 1);
    assert.equal(await row(page, reply, '#topic-messages').count(), 1);
    assert.equal(await page.locator('#main-message').inputValue(), 'Offline channel draft');
    assert.equal(await page.locator('#topic-message').inputValue(), 'Offline thread draft');
    assert.match(page.url(), new RegExp('topic=' + root.id));
  },
);

browserTest(
  'arrivals during a slow roster refresh preserve both reading positions and drafts',
  async ({ page, owner, muse, grok, send, start }) => {
    const root = await send(owner, 'Discussion with room to scroll');
    for (let index = 0; index < 12; index++) {
      await send(
        owner,
        `Earlier channel message ${index}. ` + 'Useful context to keep reading. '.repeat(30),
      );
      await send(
        owner,
        `Earlier reply ${index}. ` + 'Detailed context for this discussion. '.repeat(30),
        { reply_to: root.id },
      );
    }
    await start('topic=' + root.id);
    await page.locator('#main-message').fill('Channel draft survives');
    await page.locator('#topic-message').fill('Thread draft survives');
    const anchors = await page.evaluate(async () => {
      for (const id of ['message-scroll', 'topic-scroll'])
        document.getElementById(id).scrollTop = 220;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return ['message-scroll', 'topic-scroll'].map((id) => {
        const scroll = document.getElementById(id),
          bounds = scroll.getBoundingClientRect();
        const message = [...scroll.querySelectorAll('.message')].find(
          (element) => element.getBoundingClientRect().bottom > bounds.top,
        );
        return {
          id,
          messageId: message.dataset.message,
          offset: message.getBoundingClientRect().top - bounds.top,
        };
      });
    });
    const roster = await holdNext(page, '/api/v1/principals');
    try {
      // A resumed window refreshes its roster as well as its messages. Deliberately
      // hold the roster response while genuine SSE arrivals continue underneath.
      await dispatchOnline(page);
      await roster.requested;
      const channel = await send(muse, 'New channel message while the roster is slow');
      const reply = await send(grok, 'New thread reply while the roster is slow', {
        reply_to: root.id,
      });
      await row(page, channel).waitFor({ timeout: 5000 });
      await row(page, reply, '#topic-messages').waitFor({ timeout: 5000 });
      const shifts = await page.evaluate(
        (anchors) =>
          anchors.map((anchor) => {
            const scroll = document.getElementById(anchor.id),
              message = scroll.querySelector(`.message[data-message="${anchor.messageId}"]`);
            return Math.abs(
              message.getBoundingClientRect().top -
                scroll.getBoundingClientRect().top -
                anchor.offset,
            );
          }),
        anchors,
      );
      assert.ok(
        shifts.every((shift) => shift <= 2),
        'new arrivals preserve both visible message anchors: ' + JSON.stringify(shifts),
      );
      assert.equal(await page.locator('#main-message').inputValue(), 'Channel draft survives');
      assert.equal(await page.locator('#topic-message').inputValue(), 'Thread draft survives');
      assert.equal(await page.locator('#jump-latest').isVisible(), true);
      assert.equal(await page.locator('#jump-replies').isVisible(), true);
    } finally {
      roster.release();
    }
  },
);

browserTest(
  'a failed sidebar request retries promptly after an overlapping transcript load',
  async ({ page, owner, muse, send, start }) => {
    const root = await send(muse, 'Existing channel context');
    await start();
    const transcript = await holdNext(
      page,
      (url) => url.pathname === '/api/v1/team' && url.searchParams.get('order') === 'asc',
    );
    let fail = true;
    await page.route(
      (url) => url.pathname === '/api/v1/threads',
      async (route) => {
        if (!fail) return route.continue();
        fail = false;
        // Deliver the error only once the transcript response is held. The sidebar
        // must retain its short retry even while the message refresh is busy.
        await transcript.requested;
        await route.fulfill({
          status: 503,
          json: { error: { message: 'Temporary sidebar outage' } },
        });
      },
    );
    try {
      const direct = await send(muse, 'Discover this DM after a temporary failure', {
        to: [owner.principal.id],
      });
      await page
        .locator('#workspace-error-text')
        .filter({ hasText: 'Temporary sidebar outage' })
        .waitFor({ timeout: 5000 });
      assert.equal(await conversation(page, direct.thread_id).count(), 0);
      transcript.release();
      await conversation(page, direct.thread_id).waitFor({ timeout: 5000 });
      assert.equal(await page.locator('#thread-title').innerText(), 'Team');
      assert.equal(await row(page, root).count(), 1);
    } finally {
      transcript.release();
    }
  },
);
