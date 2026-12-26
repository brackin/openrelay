import assert from 'node:assert/strict';
import { browserTest, waitForAppIdle } from '../../helpers/native-browser.mjs';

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
// The row's status, the names it shows, and what sits at the avatar's corner.
const label = (page) =>
  line(page)
    .locator('.working-label')
    .evaluate((node) => node.firstChild.nodeValue);
const names = (page) => line(page).locator('.working-name').innerText();
const corner = (page) =>
  line(page)
    .locator('.working-companion')
    .evaluate((element) => ({
      shown: !element.hidden && element.getBoundingClientRect().width > 0,
      face:
        element.querySelector('.avatar img')?.getAttribute('src') ??
        element.querySelector('.avatar')?.textContent ??
        null,
      count: element.querySelector('.working-count')?.textContent ?? null,
    }));
const top = (page, selector) =>
  page.locator(selector).evaluate((element) => element.getBoundingClientRect().top);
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
  'a request picked up shows who is working under the last message, as one status line',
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
    assert.deepEqual(await corner(page), { shown: false, face: null, count: null });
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
    const look = await line(page).evaluate((element) => {
      const avatar = getComputedStyle(element.querySelector('.working-avatar > .avatar'));
      return {
        avatarRadius: avatar.borderRadius,
        rows: element.querySelectorAll('.working-row').length,
        faces: element.querySelectorAll('.working-faces > .working-avatar > .avatar').length,
        color: getComputedStyle(element.querySelector('.working-label')).color,
      };
    });
    // The lead face is a message's avatar: the same size and corners.
    assert.deepEqual(look, {
      avatarRadius: '8px',
      rows: 1,
      faces: 1,
      color: 'rgb(87, 83, 78)',
    });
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
    // All nine tiles move with transforms while the row and timer keep their places.
    const ring = line(page).locator('.openrelay-mark');
    const motion = await ring.evaluate((element) => {
      const animations = element.getAnimations({ subtree: true });
      return {
        tiles: element.children.length,
        names: animations.map((a) => a.animationName).sort(),
        continuous: animations.every((a) => a.effect.getTiming().iterations === Infinity),
        properties: [
          ...new Set(
            animations.flatMap((animation) =>
              animation.effect
                .getKeyframes()
                .flatMap((frame) =>
                  Object.keys(frame).filter(
                    (key) => !['offset', 'computedOffset', 'easing', 'composite'].includes(key),
                  ),
                ),
            ),
          ),
        ],
        size: [element.offsetWidth, element.offsetHeight],
      };
    });
    assert.deepEqual(motion, {
      tiles: 9,
      names: ['openrelay-centre', ...Array(8).fill('openrelay-tile'), 'openrelay-turn'],
      continuous: true,
      properties: ['transform'],
      size: [18, 18],
    });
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
    assert.equal(
      await ring
        .locator('span')
        .evaluateAll((cells) =>
          cells.every(
            (cell) => getComputedStyle(cell).transform === 'none' && cell.offsetWidth > 0,
          ),
        ),
      true,
    );
    await page.emulateMedia({ reducedMotion: null });

    await pickUp(f, grok, ask);
    await page.waitForFunction(() =>
      document.querySelector('.working-announcement')?.textContent.includes('Grok Bot'),
    );
    assert.equal(await names(page), 'Muse and Grok Bot', 'one row names both, longest first');
    assert.equal(await spoken(page), 'Muse and Grok Bot are working');
    assert.equal(await line(page).locator('.working-row').count(), 1);
    assert.equal(await line(page).locator('.working-avatar').count(), 1, 'one lead face');
    // Grok Bot's face sits at the lead face's corner, inside the row's own space.
    assert.deepEqual(await corner(page), { shown: true, face: '/avatars/grok.svg', count: null });
    const fits = await line(page).evaluate((element) => {
      const row = element.querySelector('.working-row').getBoundingClientRect(),
        face = element.querySelector('.working-companion').getBoundingClientRect(),
        copy = element.querySelector('.working-copy').getBoundingClientRect();
      return face.bottom <= row.bottom && face.right <= copy.left;
    });
    assert.ok(fits, 'the corner face stays clear of the text and inside the row');
    assert.equal(
      await page.locator('#main-working > *').count(),
      1,
      'one line for every agent working here',
    );
  },
);

browserTest(
  'four agents show one row: two names, a count of the others, and +3 on the avatar',
  { timeout: 60000 },
  async (f) => {
    const { page, owner, muse, grok, codex } = f;
    const hermes = await f.api('/agents', owner.access_key, { name: 'Hermes' });
    const ask = await f.send(owner, 'Who can take the release notes?');
    await f.start();
    await pickUp(f, muse, ask);
    await line(page).waitFor();
    for (const agent of [grok, codex, hermes]) await pickUp(f, agent, ask);
    await page.waitForFunction(() =>
      /2 others/.test(document.querySelector('.working-announcement')?.textContent || ''),
    );
    assert.equal(await names(page), 'Muse, Grok Bot and 2 others');
    assert.equal(await line(page).locator('.working-row').count(), 1);
    assert.deepEqual(await corner(page), { shown: true, face: null, count: '+3' });
    assert.equal(await spoken(page), 'Muse, Grok Bot and 2 others are working');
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
  'a DM shows “Working…” on its sidebar row and in its heading, on desktop and phone',
  { timeout: 60000 },
  async (f) => {
    const { page, owner, muse } = f;
    const ask = await f.send(owner, 'Could you draft the release summary?', {
      to: [muse.principal.id],
    });
    await f.start();
    const row = page.locator(`#dm-list .thread-item[data-id="${ask.thread_id}"]`);
    await row.waitFor();
    await pickUp(f, muse, ask);
    await row.locator('.thread-working').waitFor();
    assert.equal(await row.locator('.thread-working').innerText(), 'Working…');
    assert.equal(await row.locator('.thread-when').isHidden(), true, 'in place of its time');
    assert.equal(
      await row.locator('.presence-dot').evaluate((dot) => getComputedStyle(dot).backgroundColor),
      'rgb(22, 163, 74)',
      'an agent at work is active',
    );
    assert.match(await row.getAttribute('title'), /release summary/);
    // Team shows no line for a DM's work.
    assert.equal(await line(page).count(), 0);

    await f.start('thread=' + ask.thread_id);
    await line(page).waitFor();
    assert.equal(await names(page), 'Muse');
    const heading = page.locator('#thread-working');
    assert.equal(await heading.isVisible(), true);
    assert.equal(await heading.innerText(), 'Working…');
    assert.ok(
      Math.abs((await top(page, '#thread-working')) - (await top(page, '#thread-title'))) < 8,
      'beside the title on desktop',
    );

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(() => innerWidth === 390);
    assert.equal(await heading.isVisible(), true);
    assert.equal(await page.locator('#thread-summary').isVisible(), false);
    const title = await page
      .locator('#thread-title')
      .evaluate((element) => element.getBoundingClientRect().bottom);
    assert.ok((await top(page, '#thread-working')) >= title - 1, 'under the name on a phone');
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
      'the row fits a phone',
    );
    // On a phone, too, the row keeps the message's layout.
    assert.equal(
      await page.evaluate(() =>
        Math.round(
          document.querySelector('#main-working .working-avatar').getBoundingClientRect().left -
            document
              .querySelector('#messages .topic-entry:last-child .person-avatar')
              .getBoundingClientRect().left,
        ),
      ),
      0,
    );

    await f.send(muse, 'Done: the summary is in the notes.', {
      thread_id: ask.thread_id,
    });
    await line(page).waitFor({ state: 'detached' });
    assert.equal(await heading.isVisible(), false);
    assert.equal(await page.locator('#thread-summary').isVisible(), true);
    await page.setViewportSize({ width: 1280, height: 900 });
    await row.locator('.thread-working').waitFor({ state: 'detached' });
    assert.equal(await row.locator('.thread-when').isHidden(), true, 'the dot alone says activity');
  },
);

browserTest('reduced motion shows still text', { timeout: 60000 }, async (f) => {
  const { page, owner, muse } = f;
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const ask = await f.send(owner, 'One more thing.', { to: [muse.principal.id] });
  await pickUp(f, muse, ask);
  await f.start('thread=' + ask.thread_id);
  await line(page).waitFor();
  const still = await page.evaluate(() => {
    const parts = ['#main-working', '#thread-working', '#dm-list .thread-working'].map((selector) =>
      document.querySelector(selector),
    );
    const label = document.querySelector('#main-working .working-label');
    return {
      shown: parts.map(Boolean),
      animations: parts.flatMap((part) => part.getAnimations({ subtree: true })).length,
      bands: [...document.querySelectorAll('.shimmer-band')].map(
        (band) => getComputedStyle(band).display,
      ),
      color: getComputedStyle(label).color,
    };
  });
  assert.deepEqual(still.shown, [true, true, true]);
  assert.equal(still.animations, 0);
  assert.ok(still.bands.length >= 2 && still.bands.every((display) => display === 'none'));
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
    const next = await f.send(owner, 'Codex, one for you too.', {
      mentions: [codex.principal.id],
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
    const say = async (text) => {
      const response = await fetch(f.base + '/api/v1/me/working', {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer ' + muse.token.token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text }),
      });
      assert.equal(response.status, 200);
    };
    const shows = (text) =>
      page.waitForFunction(
        (expected) =>
          document.querySelector('#main-working .working-label')?.firstChild?.nodeValue ===
          expected,
        text,
      );
    await say('Comparing flight options');
    await shows('Comparing flight options…');
    assert.equal(await spoken(page), 'Muse is working: Comparing flight options');
    assert.equal(await names(page), 'Muse');
    await say('');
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
