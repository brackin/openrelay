import assert from 'node:assert/strict';
import { browserTest, waitForAppIdle } from '../../helpers/native-browser.mjs';
import { assertNoHorizontalOverflow } from '../../helpers/browser.mjs';

const WORKING = '**/api/v1/browser/working?*';
const line = (page) => page.locator('#main-working > .working-line');
// What a screen reader hears from the status region: its text outside aria-hidden parts.
const spoken = (page) =>
  page.locator('#main-working').evaluate((root) => {
    const walk = (node) =>
      node.nodeType === Node.TEXT_NODE
        ? node.nodeValue
        : node.nodeType === Node.ELEMENT_NODE && node.getAttribute('aria-hidden') !== 'true'
          ? [...node.childNodes].map(walk).join('')
          : '';
    return walk(root).trim();
  });
// The status and name when one agent is working.
const label = (page) =>
  line(page)
    .locator('.working-label')
    .evaluate((node) => node.firstChild.nodeValue);
const names = (page) => line(page).locator('.working-name').innerText();
async function say(f, agent, text) {
  const response = await fetch(f.base + '/api/v1/me/working', {
    method: 'PUT',
    headers: {
      Authorization: 'Bearer ' + agent.token.token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ text }),
  });
  assert.equal(response.status, 200);
}
// A pickup: the agent's first retrieval of a message delivered to it.
const pickUp = (f, agent, message) => f.api('/messages/' + message.id, agent.token.token);
// Every request for who is working, by the identity it was fenced to.
function workingRequests(page) {
  const seen = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === '/api/v1/browser/working')
      seen.push(url.searchParams.get('expected_principal_id'));
  });
  return seen;
}

browserTest(
  'a pickup shows each agent’s status and elapsed time in one live region',
  { timeout: 60000 },
  async (f) => {
    const { page, owner, muse, grok } = f;
    const requests = workingRequests(page);
    const ask = await f.send(owner, 'Please share a short summary when you are done.', {
      mentions: [muse.principal.id, grok.principal.id],
    });
    await f.start();
    assert.equal(await line(page).count(), 0, 'nobody is working before a pickup');
    const region = page.locator('#main-working');
    assert.equal(await region.getAttribute('role'), 'status');
    assert.equal(await region.getAttribute('aria-live'), 'polite');
    assert.ok(requests.length > 0 && requests.every((id) => id === owner.principal.id));

    await pickUp(f, muse, ask);
    await line(page).waitFor();
    assert.equal(await names(page), 'Muse');
    assert.equal(await label(page), 'Working');
    assert.equal(await spoken(page), 'Muse is working');
    assert.equal(await line(page).locator('.working-avatar').count(), 1);
    // The row counts the time at work in whole seconds, where a message shows its time; the status
    // region reads only who is working.
    await page.waitForFunction(() =>
      /^\d+s$/.test(document.querySelector('#main-working .working-elapsed')?.textContent || ''),
    );
    assert.equal(await line(page).locator('.agent-badge').count(), 0, 'no AI badge');
    assert.equal(await line(page).locator('.openrelay-mark[aria-hidden=true]').count(), 1);
    assert.equal(await spoken(page), 'Muse is working');
    // The line sits in the message column, under the last message.
    const placed = await line(page).evaluate((element) => ({
      column: element.closest('.message-column') !== null,
      below:
        element.getBoundingClientRect().top >=
        document.querySelector('#messages .topic-entry:last-child').getBoundingClientRect().bottom,
    }));
    assert.deepEqual(placed, { column: true, below: true });
    // The avatar and status line up with the message to come.
    const aligned = await page.evaluate(() => {
      const message = document.querySelector('#messages .topic-entry:last-child .message'),
        row = document.querySelector('#main-working .working-row'),
        box = (selector, root) => root.querySelector(selector).getBoundingClientRect();
      return {
        avatar: Math.round(box('.working-avatar', row).left - box('.person-avatar', message).left),
        size: Math.round(box('.working-avatar', row).width - box('.person-avatar', message).width),
        text: Math.round(box('.working-copy', row).left - box('.message-meta', message).left),
      };
    });
    assert.deepEqual(aligned, { avatar: 0, size: 0, text: 0 });
    const ring = line(page).locator('.openrelay-mark');
    assert.ok(await ring.evaluate((el) => el.getAnimations().length > 0));
    const turn = await ring.evaluateHandle((el) => el.getAnimations()[0]);
    const clock = line(page).locator('.working-elapsed');
    await page.waitForFunction(
      (initial) =>
        document.querySelector('#main-working .working-elapsed')?.textContent !== initial,
      await clock.textContent(),
    );
    assert.ok(
      await ring.evaluate((el, animation) => el.getAnimations()[0] === animation, turn),
      'the elapsed-time tick keeps the animation running',
    );
    await turn.dispose();
    assert.equal(
      await line(page)
        .locator('.working-label')
        .evaluate((el) => el.getAnimations({ subtree: true }).length),
      0,
    );
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(await ring.evaluate((el) => el.getAnimations({ subtree: true }).length), 0);
    assert.ok(await ring.isVisible());
    await page.emulateMedia({ reducedMotion: null });

    await pickUp(f, grok, ask);
    await page.waitForFunction(() =>
      document.querySelector('.working-announcement')?.textContent.includes('Grok Bot'),
    );
    const rows = line(page).locator('.working-row');
    assert.deepEqual(await rows.locator('.working-name').allInnerTexts(), ['Muse', 'Grok Bot']);
    assert.equal(await spoken(page), 'Muse and Grok Bot are working');
    assert.equal(await rows.locator('.working-avatar').count(), 2);
    assert.equal(await rows.locator('.openrelay-mark').count(), 1);
    assert.equal(await rows.first().locator('.openrelay-mark').count(), 1);
    await say(f, muse, 'Reviewing the tests');
    await say(f, grok, 'Checking links');
    await rows.first().getByText('Reviewing the tests…').waitFor();
    await rows.last().getByText('Checking links…').waitFor();
    assert.equal(
      await spoken(page),
      'Muse is working: Reviewing the tests. Grok Bot is working: Checking links',
    );
    await page.waitForFunction(() => {
      const elapsed = document.querySelectorAll('#main-working .working-elapsed');
      return (
        elapsed.length === 2 &&
        elapsed[1].textContent &&
        elapsed[0].textContent !== elapsed[1].textContent
      );
    });
    await page.setViewportSize({ width: 320, height: 480 });
    const dimensions = await rows.evaluateAll((items) =>
      items.map((row) => ({
        height: row.offsetHeight,
        avatar: row.querySelector('.working-avatar').offsetWidth,
        overflow: row.scrollWidth > row.clientWidth,
      })),
    );
    assert.deepEqual(dimensions, Array(2).fill({ height: 28, avatar: 20, overflow: false }));
    await assertNoHorizontalOverflow(page, 'both statuses fit on a small phone');
  },
);

browserTest(
  'three compact rows show the earliest pickups and count additional agents',
  { timeout: 60000 },
  async (f) => {
    const { page, owner, muse, grok, codex } = f;
    const hermes = await f.api('/agents', owner.access_key, { name: 'Hermes' });
    const ask = await f.send(owner, 'Who can take the release notes?');
    await f.start();
    await pickUp(f, muse, ask);
    await line(page).waitFor();
    for (const agent of [grok, codex, hermes]) await pickUp(f, agent, ask);
    const more = line(page).locator('.working-more');
    await more.filter({ hasText: '+1 more working' }).waitFor();
    const visible = await line(page).locator('.working-name').allInnerTexts();
    assert.equal(visible.length, 3);
    assert.equal(visible[0], 'Muse');
    assert.equal(
      await spoken(page),
      `Muse, ${visible[1]} and ${visible[2]} are working. 1 more working`,
    );
    await f.send(muse, 'I can take it.');
    await page.waitForFunction(() => document.querySelector('.working-more')?.textContent === '');
    assert.deepEqual((await line(page).locator('.working-name').allInnerTexts()).sort(), [
      'Codex',
      'Grok Bot',
      'Hermes',
    ]);
  },
);

browserTest(
  'a reply ends its agent’s line as it renders, and a reply in a thread ends it in the channel',
  { timeout: 60000 },
  async (f) => {
    const { page, owner, muse, grok } = f;
    // Answers who is working from the server until frozen, then repeats the last answer, as a
    // read that raced the reply would.
    let frozen = null,
      last = null;
    await page.route(WORKING, async (route) => {
      if (frozen) return route.fulfill({ json: frozen });
      const response = await route.fetch();
      last = await response.json();
      await route.fulfill({ response, json: last });
    });
    const root = await f.send(muse, 'Release notes draft is in progress.');
    const ask = await f.send(owner, 'Muse and Grok, please summarize them.', {
      mentions: [muse.principal.id, grok.principal.id],
    });
    await f.start();
    await pickUp(f, muse, ask);
    await pickUp(f, grok, ask);
    await page.waitForFunction(() =>
      document.querySelector('.working-announcement')?.textContent.includes('Grok Bot'),
    );
    frozen = last;
    assert.equal(frozen.threads[0].agents.length, 2);
    const answer = await f.send(muse, 'Here is the summary.');
    await page.locator(`#messages .message[data-message="${answer.id}"]`).waitFor();
    // The repeated read still names Muse; her reply on screen ends her row.
    assert.equal(await names(page), 'Grok Bot');
    assert.equal(await spoken(page), 'Grok Bot is working');
    await waitForAppIdle(page);
    assert.equal(await names(page), 'Grok Bot');

    // A reply in a topic belongs to the channel's conversation: the server's next read ends it.
    frozen = null;
    await f.send(grok, 'Added the API changes.', {
      reply_to: root.id,
    });
    await line(page).waitFor({ state: 'detached' });
    assert.equal(await spoken(page), '');
  },
);

browserTest(
  'an entry ends at expires_at on the page’s own clock, without another read',
  { timeout: 60000 },
  async (f) => {
    const { page, owner, muse } = f;
    const requests = workingRequests(page);
    // The server's clock runs an hour ahead of the page's; Muse picked up 42s ago and her entry
    // ends 2.5s after the answer, whenever it is read.
    let answer = null;
    await page.route(WORKING, async (route) => {
      const response = await route.fetch(),
        body = await response.json();
      if (body.threads.length && !answer) {
        const server = Date.parse(body.server_time) + 3600000;
        for (const thread of body.threads)
          for (const agent of thread.agents) {
            agent.since = new Date(server - 42000).toISOString();
            agent.expires_at = new Date(server + 2500).toISOString();
          }
        answer = { ...body, server_time: new Date(server).toISOString() };
      }
      await route.fulfill({ response, json: answer || body });
    });
    const ask = await f.send(owner, 'Quick question for you.', {
      mentions: [muse.principal.id],
    });
    await f.start();
    await pickUp(f, muse, ask);
    await line(page).waitFor();
    const shownAt = Date.now(),
      reads = requests.length;
    await line(page).waitFor({ state: 'detached', timeout: 6000 });
    const after = Date.now() - shownAt;
    assert.ok(after >= 1800 && after < 4500, 'it ended on time: ' + after + 'ms');
    assert.equal(requests.length, reads, 'expiry needs no read');
  },
);

browserTest(
  'a DM keeps its receiving label while one working row shows below the conversation',
  { timeout: 60000 },
  async (f) => {
    const { page, owner, muse } = f;
    const intro = await f.send(muse, 'What should we write?', { to: [owner.principal.id] });
    const ask = await f.send(owner, 'Could you draft the release summary?', {
      thread_id: intro.thread_id,
    });
    await pickUp(f, muse, ask);
    await f.start();
    const row = page.locator(`#dm-list .thread-item[data-id="${ask.thread_id}"]`);
    await row.waitFor();
    assert.doesNotMatch(await row.innerText(), /Working/);
    assert.match(await row.getAttribute('title'), /release summary/);
    assert.equal(await line(page).count(), 0, 'Team shows no line for work in a DM');
    const heading = page.locator('#thread-receiving');
    assert.equal(await heading.isVisible(), false);
    await row.click();
    await line(page).waitFor();
    assert.equal(await names(page), 'Muse');
    assert.equal(await spoken(page), 'Muse is working');
    assert.equal(await heading.innerText(), 'Checks when asked');
    assert.equal(
      await heading.getAttribute('href'),
      '/agents.html#wake-agent=' + muse.principal.id,
    );
    assert.doesNotMatch(await page.locator('.conversation-heading').innerText(), /Working/);
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(await heading.isVisible(), true);
      assert.ok((await heading.boundingBox()).height >= 44);
      assert.equal(await page.locator('#thread-summary').isVisible(), false);
      const centered = await heading.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const box = range.getBoundingClientRect();
        const title = document.querySelector('#thread-title').getBoundingClientRect();
        return (
          box.top >= title.bottom - 1 && Math.abs(box.left + box.width / 2 - innerWidth / 2) < 1
        );
      });
      assert.equal(centered, true, 'the subtitle text is centered under the name');
      await assertNoHorizontalOverflow(page, 'the row fits a phone');
    }
    // On a phone, too, the row keeps the message's layout.
    assert.equal(
      await page.evaluate(() =>
        Math.round(
          document.querySelector('#main-working .working-avatar').getBoundingClientRect().left -
            document.querySelector('#messages .topic-entry .person-avatar').getBoundingClientRect()
              .left,
        ),
      ),
      0,
    );

    await f.send(muse, 'Done: the summary is in the notes.', {
      thread_id: ask.thread_id,
    });
    await line(page).waitFor({ state: 'detached' });
    assert.equal(await heading.innerText(), 'Checks when asked');
    await page.setViewportSize({ width: 1280, height: 900 });
    const dot = row.locator('.presence-dot');
    assert.equal(await dot.getAttribute('aria-label'), 'Checks when asked');
    assert.notEqual(
      await dot.evaluate((element) => getComputedStyle(element).backgroundColor),
      'rgb(22, 163, 74)',
      'a manually prompted answer cannot turn on automatic notifications',
    );
  },
);

browserTest(
  'the receiving label follows a live receiver, disappears offline and stays out of observed DMs',
  async (f, t) => {
    const { page, owner, muse, codex, base } = f;
    const mine = await f.send(owner, 'Please review this', { to: [muse.principal.id] });
    const theirs = await f.send(codex, 'Planning', { to: [muse.principal.id] });
    const stream = await fetch(base + '/api/v1/receiver/events', {
      headers: { Authorization: 'Bearer ' + muse.token.token },
      signal: t.signal,
    });
    assert.equal(stream.status, 200);
    try {
      await f.start('thread=' + mine.thread_id);
      const heading = page.locator('#thread-receiving');
      const dot = page.locator(`#dm-list [data-id="${mine.thread_id}"] .presence-dot`);
      assert.equal(await heading.innerText(), 'Notified automatically');
      assert.equal(
        await heading.getAttribute('href'),
        '/agents.html#wake-agent=' + muse.principal.id,
      );
      assert.equal(await dot.getAttribute('aria-label'), 'Notified automatically');
      assert.equal(
        await dot.evaluate((element) => getComputedStyle(element).backgroundColor),
        'rgb(22, 163, 74)',
        'a configured receiver can be quiet',
      );
      await page.locator('#main-message').fill('Still writing');
      await page.context().setOffline(true);
      await heading.waitFor({ state: 'hidden' });
      assert.equal(await heading.getAttribute('href'), null);
      assert.equal(await dot.getAttribute('data-receiving'), null);
      assert.equal(await page.locator('#main-message').inputValue(), 'Still writing');
      await page.context().setOffline(false);
      await heading.waitFor();
      await f.start('thread=' + theirs.thread_id);
      await page.locator('#observer-note').waitFor();
      assert.equal(await heading.isVisible(), false);
      assert.equal(await heading.getAttribute('href'), null);
    } finally {
      await stream.body.cancel();
    }
  },
);

browserTest('reduced motion keeps the single work status still', { timeout: 60000 }, async (f) => {
  const { page, owner, muse } = f;
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const ask = await f.send(owner, 'One more thing.', { to: [muse.principal.id] });
  await pickUp(f, muse, ask);
  await f.start('thread=' + ask.thread_id);
  await line(page).waitFor();
  const still = await line(page).evaluate((row) => ({
    animations: row.getAnimations({ subtree: true }).length,
    color: getComputedStyle(row.querySelector('.working-label')).color,
  }));
  assert.equal(still.animations, 0);
  assert.equal(still.color, 'rgb(87, 83, 78)');
});

browserTest(
  'the line never moves a reader holding their place, and keeps a pinned reader pinned',
  { timeout: 90000 },
  async (f) => {
    const { page, owner, muse, grok, codex } = f;
    const root = await f.send(muse, 'Thread for the API notes.');
    for (let index = 0; index < 36; index++)
      await f.send(muse, `Status line ${index + 1} of the long afternoon\nand its details`);
    const ask = await f.send(owner, 'Grok, please check the API notes.', {
      mentions: [grok.principal.id],
    });
    await f.start();
    const scroller = page.locator('#message-scroll');
    const place = () =>
      scroller.evaluate((scroll) => {
        const bounds = scroll.getBoundingClientRect(),
          row = [...scroll.querySelectorAll('.topic-entry')].find(
            (entry) => entry.getBoundingClientRect().top >= bounds.top,
          );
        return {
          id: row.dataset.message,
          top: row.getBoundingClientRect().top,
          scroll: scroll.scrollTop,
          fromEnd: scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight,
        };
      });
    await scroller.evaluate((scroll) => {
      scroll.scrollTop = scroll.scrollHeight - scroll.clientHeight - 700;
    });
    await waitForAppIdle(page);
    const reading = await place();
    assert.ok(reading.fromEnd > 600, JSON.stringify(reading));

    await pickUp(f, grok, ask);
    await line(page).waitFor();
    await waitForAppIdle(page);
    const during = await place();
    assert.equal(during.id, reading.id);
    assert.ok(Math.abs(during.top - reading.top) < 1, JSON.stringify({ reading, during }));
    // Grok replies in a thread: the next read ends the line, which fades and then goes.
    await f.send(grok, 'Checked: two endpoints changed.', {
      reply_to: root.id,
    });
    await line(page).waitFor({ state: 'detached' });
    await waitForAppIdle(page);
    const after = await place();
    assert.equal(after.id, reading.id);
    assert.ok(Math.abs(after.top - reading.top) < 1, JSON.stringify({ reading, after }));

    // At the end, the reader stays at the end as the line comes and goes.
    await scroller.evaluate((scroll) => {
      scroll.scrollTop = scroll.scrollHeight;
    });
    const next = await f.send(owner, 'One more request for both of you.', {
      mentions: [codex.principal.id, grok.principal.id],
    });
    await page.locator(`#messages .message[data-message="${next.id}"]`).waitFor();
    await waitForAppIdle(page);
    assert.ok((await place()).fromEnd <= 2);
    await pickUp(f, codex, next);
    await line(page).waitFor();
    await waitForAppIdle(page);
    assert.ok((await place()).fromEnd <= 2, 'pinned to the end with the line');
    assert.ok(
      (await line(page).evaluate((element) => element.getBoundingClientRect().bottom)) <=
        (await scroller.evaluate((scroll) => scroll.getBoundingClientRect().bottom)),
      'the line shows',
    );
    await pickUp(f, grok, next);
    await line(page).locator('.working-row').nth(1).waitFor();
    assert.ok((await place()).fromEnd <= 2, 'still pinned as more agents join');
    await f.send(grok, 'Done with my part.');
    await line(page).locator('.working-row').nth(1).waitFor({ state: 'detached' });
    assert.ok((await place()).fromEnd <= 2, 'still pinned as one agent remains');
    const reply = await f.send(codex, 'On it, done.');
    await page.locator(`#messages .message[data-message="${reply.id}"]`).waitFor();
    await line(page).waitFor({ state: 'detached' });
    await waitForAppIdle(page);
    assert.ok((await place()).fromEnd <= 2, 'still pinned after the reply replaces the line');
  },
);

browserTest(
  'work picked up in a reply thread shows in that thread, and on its reply link while it is closed',
  { timeout: 60000 },
  async (f) => {
    const { page, owner, muse } = f;
    const root = await f.send(owner, 'Plan for the Friday release.');
    const ask = await f.send(owner, 'Muse, can you check the dates?', {
      reply_to: root.id,
      mentions: [muse.principal.id],
    });
    await f.start();
    await pickUp(f, muse, ask);
    // Closed, the thread's reply link says who is replying, in place of the last reply's time.
    const entry = page.locator(`#messages > .topic-entry[data-message="${root.id}"]`);
    await entry.locator('.reply-working').waitFor();
    assert.equal(
      await entry.locator('.reply-working-label').evaluate((node) => node.firstChild.nodeValue),
      'Muse is replying…',
    );
    assert.equal(await entry.locator('.reply-last').isVisible(), false);
    assert.equal(
      await entry.locator('.reply-working > .openrelay-mark').evaluate((mark) => mark.offsetWidth),
      13,
    );
    assert.equal(
      await entry
        .locator('.reply-working > .openrelay-mark')
        .evaluate((mark) => mark.getAnimations({ subtree: true }).length),
      1,
      'one moving layer on a collapsed thread',
    );
    assert.equal(await line(page).count(), 0, 'the channel shows no row for it');

    const indicator = await entry.locator('.reply-working').evaluateHandle((node) => node);
    await f.send(owner, 'Please include the time zone.', { reply_to: root.id });
    await entry.getByText('2 replies', { exact: true }).waitFor();
    assert.ok(
      await indicator.evaluate((node) => node.isConnected),
      'the activity mark keeps animating',
    );

    // Open, the row moves into the thread under its last reply, lined up with the replies.
    await entry.locator('.reply-count').click();
    const thread = page.locator('#topic-working > .working-line');
    await thread.waitFor();
    assert.equal(await page.locator('#topic-working').getAttribute('role'), 'status');
    assert.deepEqual(await thread.locator('.working-name').allInnerTexts(), ['Muse']);
    assert.equal(await thread.locator('.working-label').innerText(), 'Working');
    assert.equal(await entry.locator('.reply-working').count(), 0, 'not on the link as well');
    assert.equal(await line(page).count(), 0, 'nor in the channel');
    const placed = await page.evaluate(() => {
      const reply = document.querySelector('#topic-messages > .message:last-child'),
        row = document.querySelector('#topic-working .working-row');
      return {
        below: row.getBoundingClientRect().top >= reply.getBoundingClientRect().bottom - 1,
        avatar: Math.round(
          row.querySelector('.working-avatar').getBoundingClientRect().left -
            reply.querySelector('.person-avatar').getBoundingClientRect().left,
        ),
      };
    });
    assert.deepEqual(placed, { below: true, avatar: 0 });

    // Her reply lands in the thread and ends the row.
    const answer = await f.send(muse, 'Dates checked: Friday works.', {
      reply_to: root.id,
    });
    await page.locator(`#topic-messages > .message[data-message="${answer.id}"]`).waitFor();
    await thread.waitFor({ state: 'detached' });
    assert.equal(await line(page).count(), 0);
  },
);

browserTest(
  'work in a thread whose first message is not loaded shows under the transcript, marked as in a thread',
  { timeout: 60000 },
  async (f) => {
    const { page, owner, muse } = f;
    await page.route(WORKING, async (route) => {
      const response = await route.fetch(),
        body = await response.json();
      for (const entry of body.threads)
        for (const agent of entry.agents) agent.topic_root_id = 'msg_not_loaded';
      await route.fulfill({ response, json: body });
    });
    const ask = await f.send(owner, 'Muse, a quick one.', {
      mentions: [muse.principal.id],
    });
    await f.start();
    await pickUp(f, muse, ask);
    await line(page).waitFor();
    assert.equal(await names(page), 'Muse');
    assert.equal(await label(page), 'Replying in a thread…');
    assert.equal(await spoken(page), 'Muse is working');
  },
);

browserTest(
  'an agent’s own status replaces “Working” live and clears back',
  { timeout: 60000 },
  async (f) => {
    const { page, owner, muse } = f;
    const ask = await f.send(owner, 'Find me three flight options.', {
      mentions: [muse.principal.id],
    });
    await f.start();
    await pickUp(f, muse, ask);
    await line(page).waitFor();
    assert.equal(await label(page), 'Working');
    const shows = (text) =>
      page.waitForFunction(
        (expected) =>
          document.querySelector('#main-working .working-label')?.firstChild?.nodeValue ===
          expected,
        text,
      );
    await say(f, muse, 'Comparing flight options');
    await shows('Comparing flight options…');
    assert.equal(await spoken(page), 'Muse is working: Comparing flight options');
    assert.equal(await names(page), 'Muse');
    await say(f, muse, '');
    await shows('Working');
    assert.equal(await spoken(page), 'Muse is working');
  },
);

browserTest(
  'acknowledging without replying or reacting with an emoji clears the Working line live',
  { timeout: 60000 },
  async (f) => {
    const { page, owner, muse } = f;
    const first = await f.send(owner, 'Thanks, all set here.', {
      mentions: [muse.principal.id],
    });
    await f.start();
    await pickUp(f, muse, first);
    await line(page).waitFor();
    assert.equal(await names(page), 'Muse');
    await f.api('/messages/' + first.id + '/ack', muse.token.token, {});
    await line(page).waitFor({ state: 'detached' });

    const second = await f.send(owner, 'Sounds good!', {
      mentions: [muse.principal.id],
    });
    await pickUp(f, muse, second);
    await line(page).waitFor();
    const reacted = await fetch(f.base + '/api/v1/messages/' + second.id + '/reactions', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + muse.token.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ emoji: '👍' }),
    });
    assert.equal(reacted.status, 200);
    await line(page).waitFor({ state: 'detached' });
  },
);

browserTest(
  'a conversation-scoped working status set after an interim reply stays visible in Chat',
  { timeout: 60000 },
  async (f) => {
    const { page, owner, muse } = f;
    const ask = await f.send(owner, 'Research flight options and write it up.', {
      mentions: [muse.principal.id],
    });
    await f.start();
    await pickUp(f, muse, ask);
    await line(page).waitFor();
    await f.send(muse, 'On it.', { reply_to: ask.id });
    await line(page).waitFor({ state: 'detached' });
    const say = await fetch(f.base + '/api/v1/me/working', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + muse.token.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: 'Comparing flight options', thread_id: 'thr_team' }),
    });
    assert.equal(say.status, 200);
    await line(page).waitFor();
    assert.equal(await label(page), 'Comparing flight options…');
    await f.send(muse, 'Here are the top three flights.', { reply_to: ask.id });
    await line(page).waitFor({ state: 'detached' });
  },
);
