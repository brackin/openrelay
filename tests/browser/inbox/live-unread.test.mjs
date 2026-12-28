import assert from 'node:assert/strict';
import { captureProof, settleLayout, assertNoHorizontalOverflow } from '../../helpers/browser.mjs';
import {
  browserTest,
  waitForAppIdle,
  topicButton,
  routeOnce,
} from '../../helpers/native-browser.mjs';

async function summary(f) {
  const response = await f.page.request.get(f.base + '/api/v1/browser/unread');
  assert.equal(response.status(), 200);
  return response.json();
}
async function waitUntil(run, predicate, message) {
  const until = Date.now() + 10000;
  let value;
  do {
    value = await run();
    if (predicate(value)) return value;
    await new Promise((done) => setTimeout(done, 100));
  } while (Date.now() < until);
  assert.fail(message + ': ' + JSON.stringify(value));
}

// Every arrival is announced, while only the first sender gets a visible dot.
async function assertArrivalMarkers(page, ids) {
  const { dots, labels } = await page.locator('#messages').evaluate((list) => {
    const dots = [],
      labels = [];
    for (const row of list.querySelectorAll('.message[data-message]')) {
      const id = row.dataset.message;
      const mark = getComputedStyle(row.querySelector('.message-meta > strong'), '::after');
      if (mark.content !== 'none' && mark.display !== 'none')
        dots.push([id, mark.width, mark.height, mark.borderRadius]);
      for (const label of row.querySelectorAll('.new-message-label.sr-only'))
        labels.push([id, label.textContent.trim()]);
    }
    return { dots, labels };
  });
  assert.deepEqual(
    dots,
    ids.slice(0, 1).map((id) => [id, '7px', '7px', '50%']),
  );
  assert.deepEqual(
    labels,
    ids.map((id) => [id, 'New message.']),
  );
}

browserTest(
  'recent chronological roots and paged replies receive their latest messages automatically',
  { timeout: 60000 },
  async ({ page, owner, muse, send, start }) => {
    const roots = [];
    for (let i = 0; i < 42; i++) roots.push(await send(owner, 'Root ' + i));
    const replies = [];
    for (let i = 0; i < 34; i++)
      replies.push(
        await send(owner, 'Reply ' + i, {
          reply_to: roots[0].id,
          mentions: [muse.principal.id],
        }),
      );
    await start();
    assert.equal(await page.locator('#messages .message').count(), 30);
    assert.equal(
      await page.locator('#messages .message').first().getAttribute('data-message'),
      roots[12].id,
    );
    assert.equal(
      await page.locator('#messages .message').last().getAttribute('data-message'),
      roots[41].id,
    );
    assert.equal(await page.locator('#more-messages').isVisible(), true);
    assert.equal(await page.locator('#team-intro,[data-action="follow"],#topic-follow').count(), 0);
    await page.locator('#main-message').fill('Draft stays here');
    const latest = await send(muse, 'Live latest root');
    await page
      .locator(`#messages .message[data-message="${latest.id}"]`)
      .waitFor({ timeout: 10000 });
    assert.equal(await page.locator('#main-message').inputValue(), 'Draft stays here');
    assert.equal(await page.locator('#more-messages').isVisible(), true);
    await page.evaluate((id) => {
      location.hash = 'topic=' + id;
    }, roots[0].id);
    await page.locator('#topic-messages .message').last().waitFor();
    assert.equal(await page.locator('#topic-messages .message').count(), 30);
    assert.equal(
      await page.locator('#topic-messages .message').first().getAttribute('data-message'),
      replies[4].id,
    );
    const reply = await send(muse, 'New branch reply', {
      reply_to: roots[0].id,
    });
    await page
      .locator(`#topic-messages .message[data-message="${reply.id}"]`)
      .waitFor({ timeout: 10000 });
    assert.equal(await page.locator('#more-replies').isVisible(), true);
    await page.waitForFunction(
      () => document.querySelector('#topic-reply-count').textContent === '35 replies',
    );
    await page.locator('#more-replies').click();
    await page.locator(`#topic-messages .message[data-message="${replies[0].id}"]`).waitFor();
    assert.equal(await page.locator('#topic-messages .message').count(), 35);
  },
);

browserTest('loaded history cannot crowd a new message out of the unread batch', async (f) => {
  const { page, owner, muse } = f;
  for (let i = 0; i < 100; i++) await f.send(owner, 'Earlier post ' + i);
  await f.start();
  for (const count of [60, 90, 100]) {
    await page.locator('#more-messages').dispatchEvent('click');
    await page
      .locator('#messages .message')
      .nth(count - 1)
      .waitFor();
    await waitForAppIdle(page);
  }
  const latest = await f.send(muse, 'New arrival');
  await page.locator(`#messages .message[data-message="${latest.id}"]`).waitFor();
  await waitUntil(
    () => summary(f),
    (result) => !result.conversations.length,
    'the latest post was marked seen after paging through history',
  );
});

browserTest(
  'visible DM replies clear unread inline; new-on-arrival markers persist only for that visit',
  { timeout: 60000 },
  async (f) => {
    const { page, owner, muse } = f;
    const root = await f.send(muse, 'Direct root for the owner', {
      to: [owner.principal.id],
    });
    const reply = await f.send(muse, 'An inline DM reply', {
      thread_id: root.thread_id,
      reply_to: root.id,
    });
    const seenBatches = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/v1/browser/read')
        seenBatches.push(request.postDataJSON().message_ids);
    });
    await f.start('thread=' + root.thread_id);
    await page.locator('#messages .message.is-new').first().waitFor();
    assert.equal(
      await page.locator('#messages .message').count(),
      2,
      'roots and replies share one DM timeline',
    );
    assert.equal(
      await page
        .locator('#messages')
        .innerText()
        .then((text) => text.includes('An inline DM reply')),
      true,
    );
    await waitUntil(
      () => summary(f),
      (value) => value.conversations.length === 0,
      'visible root and reply are seen',
    );
    assert.ok(seenBatches.some((ids) => ids.includes(root.id)));
    assert.ok(seenBatches.some((ids) => ids.includes(reply.id)));
    assert.equal(
      await page.locator('#messages .message.is-new').count(),
      2,
      'arrival highlight remains after seen',
    );
    await assertArrivalMarkers(page, [root.id, reply.id]);
    assert.equal(
      await page
        .locator('#messages > .message-day-divider + .topic-entry.is-unread-boundary')
        .getAttribute('data-message'),
      root.id,
      'the first sender follows the date without another divider',
    );
    assert.doesNotMatch(
      await page
        .locator('#messages .message-day-divider > span')
        .first()
        .evaluate((day) => getComputedStyle(day, '::after').content),
      /New/,
    );
    await page
      .locator(`[data-action="thread"][data-id="${root.thread_id}"] .conversation-unread`)
      .waitFor({ state: 'hidden' });
    await page.reload();
    await page.locator('#messages .message').first().waitFor();
    await waitForAppIdle(page);
    assert.equal(
      await page.locator('#messages .message.is-new').count(),
      0,
      'durable seen state survives reload',
    );
    await assertArrivalMarkers(page, []);
    const latest = await f.send(muse, 'A live inline reply', {
      thread_id: root.thread_id,
      reply_to: reply.id,
    });
    await page.locator(`#messages .message.is-new[data-message="${latest.id}"]`).waitFor();
    await assertArrivalMarkers(page, [latest.id]);
    await waitUntil(
      () => summary(f),
      (value) => value.conversations.length === 0,
      'live visible reply is eventually seen',
    );
    assert.equal(await page.locator('#topic-panel').isHidden(), true);
    // The database write can complete before the browser receives its unread summary.
    await page.locator('#missed-messages[hidden]').waitFor({ state: 'attached', timeout: 5000 });
    assert.equal(
      (await f.status(root)).readers.length,
      0,
      'human seen never writes an agent receipt',
    );
    assert.equal((await f.status(reply)).readers.length, 0);
    await page.setViewportSize({ width: 390, height: 844 });
    await settleLayout(page);
    await assertArrivalMarkers(page, [latest.id]);
    await captureProof(page, 'live-unread/mobile-unread-replies.png');
    await assertNoHorizontalOverflow(page);
  },
);

browserTest(
  'a reply arriving in the thread you are reading never flashes unread in the sidebar',
  { timeout: 60000 },
  async (f) => {
    const { page, owner, muse } = f;
    const root = await f.send(owner, 'Plan the offsite');
    await f.send(muse, 'First idea', { reply_to: root.id });
    await f.start();
    await topicButton(page, root).click();
    await page.locator('#topic-messages .message').first().waitFor();
    await waitUntil(
      () => summary(f),
      (value) => value.conversations.length === 0,
      'the opened thread is seen',
    );
    await waitForAppIdle(page);
    // Records every moment Jump to unread, Team's dot or the Inbox count shows.
    await page.evaluate(() => {
      const flashes = [];
      Object.assign(window, { sidebarFlashes: flashes });
      const check = () => {
        if (!document.querySelector('#missed-messages').hidden) flashes.push('jump to unread');
        if (document.querySelector('#team-link .conversation-unread')) flashes.push('team dot');
        if (
          [...document.querySelectorAll('[data-inbox-count]')].some(
            (count) => !count.hidden && count.getClientRects().length,
          )
        )
          flashes.push('inbox count');
      };
      new MutationObserver(check).observe(document.querySelector('#sidebar'), {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
    });
    // A real network takes a moment to record a read; without waiting for it, the sidebar would
    // show the reply as unread meanwhile.
    await page.route('**/api/v1/browser/read', async (route) => {
      await new Promise((done) => setTimeout(done, 400));
      await route.continue();
    });
    const reply = await f.send(muse, '@Owner second idea, arriving while you read', {
      reply_to: root.id,
      mentions: [owner.principal.id],
    });
    await page.locator(`#topic-messages .message[data-message="${reply.id}"]`).waitFor();
    await waitUntil(
      () => summary(f),
      (value) => value.conversations.length === 0,
      'the arriving reply is seen',
    );
    await waitForAppIdle(page);
    await page.waitForTimeout(300);
    assert.deepEqual(
      await page.evaluate(() => [...new Set(/** @type {any} */ (window).sidebarFlashes)]),
      [],
    );
  },
);

browserTest(
  'missed messages can open an old conversation missing from the first sidebar page',
  { timeout: 60000 },
  async (f) => {
    const { page, owner, muse } = f;
    const root = await f.send(muse, 'Old direct message waiting for you', {
      to: [owner.principal.id],
    });
    for (let i = 0; i < 33; i++) {
      const { thread } = await f.api('/threads', owner.access_key, {
        kind: 'group',
        title: 'Later group ' + i,
        members: [muse.principal.id],
      });
      // Discovery follows message activity now; empty new groups do not bury an
      // active DM. Own messages keep this fixture's one unread target unchanged.
      await f.send(owner, 'Newer conversation activity', { thread_id: thread.id });
    }
    await f.start();
    assert.equal(
      await page.locator(`[data-action="thread"][data-id="${root.thread_id}"]`).count(),
      0,
    );
    await page.locator('#inbox-link').click();
    await page.locator('#missed-messages').click();
    await page.locator(`#messages .message[data-message="${root.id}"]`).waitFor();
    assert.equal(await page.locator('#thread-title').innerText(), 'Muse');
    await waitUntil(
      () => summary(f),
      (value) => value.conversations.length === 0,
      'old message marked only after jump',
    );
  },
);

browserTest(
  'owner observer deep links show DM replies with no composer; Jump to unread loads and marks older messages',
  { timeout: 60000 },
  async (f) => {
    const { page, muse, grok } = f;
    const root = await f.send(muse, 'Agent-only root', { to: [grok.principal.id] });
    const replies = [];
    for (let i = 0; i < 36; i++)
      replies.push(
        await f.send(muse, 'Agent reply ' + i + '\n' + 'Context details. '.repeat(20), {
          thread_id: root.thread_id,
          reply_to: root.id,
        }),
      );
    await f.start('thread=' + root.thread_id);
    await page.locator('#observer-note').waitFor();
    assert.equal(await page.locator('#main-composer').isHidden(), true);
    assert.equal(await page.locator('#topic-composer').isHidden(), true);
    assert.equal(await page.locator('#messages [data-action="open-topic"]').count(), 0);
    const value = await waitUntil(
      () => summary(f),
      (value) => value.conversations[0]?.unread_count < 37,
      'the loaded messages are seen',
    );
    assert.equal(value.conversations[0].unread_count, 7, 'messages not loaded yet stay unread');
    assert.equal(value.conversations[0].first_unread_message_id, root.id);
    await page.locator('#inbox-link').click();
    await page.locator('#missed-messages').click();
    await page.locator(`#messages .message[data-message="${root.id}"]`).waitFor();
    await waitUntil(
      () => summary(f),
      (value) => value.conversations.length === 0,
      'jumping loads and marks the rest',
    );
    assert.equal(
      await page.locator(`#messages .message[data-message="${replies[0].id}"]`).count(),
      1,
    );
    assert.match(page.url(), new RegExp('thread=' + root.thread_id));
    assert.equal(await page.locator('#topic-panel').isHidden(), true);
  },
);

browserTest(
  'slow loads use bounded change checks and transient unread failures recover promptly',
  { timeout: 60000 },
  async ({ page, muse, send, start }) => {
    const root = await send(muse, 'Slow reply branch');
    await send(muse, 'Inside slow branch', { reply_to: root.id });
    await start();
    const { promise: held, resolve: release } = Promise.withResolvers();
    const { promise: requested, resolve: arrived } = Promise.withResolvers();
    let first = true,
      checks = 0;
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/v1/browser/changes') checks++;
    });
    await page.route('**/api/v1/topics/' + root.id + '?*', async (route) => {
      if (!first) return route.continue();
      first = false;
      arrived();
      await held;
      await route.continue();
    });
    await topicButton(page, root).click();
    await requested;
    const before = checks;
    await new Promise((done) => setTimeout(done, 4500));
    assert.ok(checks - before <= 4, 'in-flight branch must not spin change probes');
    release();
    await page.locator('#topic-messages .message').waitFor();
    let fail = true,
      failedAt = 0;
    await page.route('**/api/v1/browser/unread?*', async (route) => {
      if (!fail) return route.continue();
      fail = false;
      failedAt = Date.now();
      await route.fulfill({ status: 503, json: { error: { message: 'Temporary test outage' } } });
    });
    const newReply = await send(muse, 'Unread status retries promptly', {
      reply_to: root.id,
    });
    await page
      .locator(`#topic-messages .message[data-message="${newReply.id}"]`)
      .waitFor({ timeout: 10000 });
    await page
      .locator(`#topic-messages .message.is-new[data-message="${newReply.id}"]`)
      .waitFor({ timeout: 8000 });
    assert.ok(
      failedAt && Date.now() - failedAt < 8000,
      'failed unread reconciliation retries before metadata fallback',
    );
  },
);

browserTest('a hidden tab marks nothing seen until it is shown', { timeout: 60000 }, async (f) => {
  const { page, owner, muse } = f;
  const target = await f.send(muse, 'Opened while the tab is in the background', {
    to: [owner.principal.id],
  });
  await page.addInitScript(() => {
    window.testHidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.testHidden });
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (window.testHidden ? 'hidden' : 'visible'),
    });
  });
  await f.start();
  await page.evaluate(() => {
    window.testHidden = true;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.locator(`[data-action="thread"][data-id="${target.thread_id}"]`).click();
  await page.locator(`#messages .message[data-message="${target.id}"]`).waitFor();
  await new Promise((done) => setTimeout(done, 1000));
  assert.equal(
    (await summary(f)).conversations[0]?.first_unread_message_id,
    target.id,
    'a hidden tab does not mark messages seen',
  );
  await page.evaluate(() => {
    window.testHidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await waitUntil(
    () => summary(f),
    (value) => value.conversations.length === 0,
    'showing the tab marks the open conversation seen',
  );
});

browserTest(
  'an incomplete read confirmation retries the thread, including replies above the page',
  async (f) => {
    const { page } = f;
    const root = await f.send(f.owner, 'Opened after a busy morning');
    for (let i = 0; i < 31; i++) await f.send(f.muse, 'Earlier reply ' + i, { reply_to: root.id });
    await f.start();
    await waitForAppIdle(page);
    const warnings = [],
      marks = [];
    page.on('console', (event) => {
      if (event.text().includes('browser_read_sync_failed')) warnings.push(event.text());
    });
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/v1/browser/read')
        marks.push(request.postDataJSON());
    });
    await routeOnce(page, '**/api/v1/browser/read', (route) => route.fulfill({ json: {} }));
    await topicButton(page, root).click();
    await page.locator('#topic-messages .message').last().waitFor();
    await waitForAppIdle(page);
    assert.equal(warnings.length, 1);
    await waitUntil(
      () => summary(f),
      (result) => result.conversations.length === 0,
      'the hidden reply was marked too',
    );
    assert.equal(marks[0].topic_id, root.id);
    assert.deepEqual(marks, [marks[0], marks[0]]);
  },
);
