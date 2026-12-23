import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture as fixture, waitForAppIdle } from '../../helpers/native-browser.mjs';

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

test(
  'a first DM appears live without navigating away or losing the channel draft',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, owner, muse, grok, team } = f;
    const root = await f.send(grok.token.token, 'Current channel conversation', {
      thread_id: team.id,
    });
    await f.start();
    await page.locator('#main-message').fill('Keep my channel draft');
    const direct = await f.send(muse.token.token, 'The first message in a new conversation', {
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
    const next = await f.send(muse.token.token, 'A second live DM', {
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

test(
  'a slow sidebar discovery does not hold back replies in the open thread',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, owner, muse, grok, team } = f;
    const root = await f.send(muse.token.token, 'An open discussion', { thread_id: team.id });
    await f.send(grok.token.token, 'Already in the discussion', {
      thread_id: team.id,
      reply_to: root.id,
    });
    await f.start('topic=' + root.id);
    await page.locator('#main-message').fill('Channel draft');
    await page.locator('#topic-message').fill('Thread draft');
    const summary = await holdNext(page, '/api/v1/threads');
    try {
      const direct = await f.send(muse.token.token, 'A newly discovered DM', {
        to: [owner.principal.id],
      });
      await summary.requested;
      const reply = await f.send(
        grok.token.token,
        'The thread remains live while its sidebar is slow',
        { thread_id: team.id, reply_to: root.id },
      );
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

test(
  'slow read receipts never block incoming messages or new conversations',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, owner, muse, grok, team } = f;
    await f.send(muse.token.token, 'Existing channel context', { thread_id: team.id });
    await f.start();
    await page.locator('#main-message').fill('Still composing');
    const receipts = await holdNext(page, '/api/v1/threads/' + team.id + '/receipts');
    try {
      const first = await f.send(muse.token.token, 'First incoming message', {
        thread_id: team.id,
      });
      await row(page, first).waitFor({ timeout: 5000 });
      await receipts.requested;
      const second = await f.send(grok.token.token, 'Arrives while the receipt request is held', {
        thread_id: team.id,
      });
      await row(page, second).waitFor({ timeout: 5000 });
      const direct = await f.send(muse.token.token, 'A new DM while read receipts are slow', {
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

test(
  'reconnecting catches up channel, thread and new DM arrivals without reloading',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, owner, muse, grok, team } = f;
    const root = await f.send(muse.token.token, 'Discussion before disconnect', {
      thread_id: team.id,
    });
    await f.send(grok.token.token, 'Existing reply', { thread_id: team.id, reply_to: root.id });
    await f.start('topic=' + root.id);
    await page.locator('#main-message').fill('Offline channel draft');
    await page.locator('#topic-message').fill('Offline thread draft');
    await page.context().setOffline(true);
    await page.waitForFunction(() => navigator.onLine === false);
    const channel = await f.send(muse.token.token, 'Sent while the browser was offline', {
      thread_id: team.id,
    });
    const reply = await f.send(grok.token.token, 'Reply sent during disconnect', {
      thread_id: team.id,
      reply_to: root.id,
    });
    const direct = await f.send(muse.token.token, 'A DM created during disconnect', {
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

test(
  'arrivals during a slow roster refresh preserve both reading positions and drafts',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, owner, muse, grok, team } = f;
    const root = await f.send(owner.access_key, 'Discussion with room to scroll', {
      thread_id: team.id,
    });
    for (let index = 0; index < 12; index++) {
      await f.send(
        owner.access_key,
        `Earlier channel message ${index}. ` + 'Useful context to keep reading. '.repeat(30),
        { thread_id: team.id },
      );
      await f.send(
        owner.access_key,
        `Earlier reply ${index}. ` + 'Detailed context for this discussion. '.repeat(30),
        { thread_id: team.id, reply_to: root.id },
      );
    }
    await f.start('topic=' + root.id);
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
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await roster.requested;
      const channel = await f.send(
        muse.token.token,
        'New channel message while the roster is slow',
        { thread_id: team.id },
      );
      const reply = await f.send(grok.token.token, 'New thread reply while the roster is slow', {
        thread_id: team.id,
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

test(
  'a failed sidebar request retries promptly after an overlapping transcript load',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, owner, muse, team } = f;
    const root = await f.send(muse.token.token, 'Existing channel context', { thread_id: team.id });
    await f.start();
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
      const direct = await f.send(muse.token.token, 'Discover this DM after a temporary failure', {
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
