import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture as fixture, waitForAppIdle } from '../../helpers/native-browser.mjs';

async function trackMotion(page) {
  await page.addInitScript(() => {
    window.chatEffects = [];
    window.chatCompletions = [];
    const animate = Element.prototype.animate;
    const bounds = (element) => {
      const rect = element.getBoundingClientRect();
      return [rect.top, rect.left, rect.width, rect.height];
    };
    Element.prototype.animate = function (frames, options) {
      const row = this.closest('.message[data-message]'),
        scroll = row?.closest('.message-scroll,.topic-scroll');
      const id = row?.dataset.message || this.id;
      const target = this.classList.contains('message-body')
        ? 'message-body'
        : this.classList.contains('person-avatar')
          ? 'person-avatar'
          : this.classList.contains('message')
            ? 'message'
            : this.id;
      const before = row && {
        row: bounds(row),
        scroll: bounds(scroll),
        scrollTop: scroll.scrollTop,
      };
      const effect = animate.call(this, frames, options);
      window.chatEffects.push({
        id,
        target,
        frames,
        options,
        before,
        after: row && {
          row: bounds(row),
          scroll: bounds(scroll),
          scrollTop: scroll.scrollTop,
          rowTransform: getComputedStyle(row).transform,
          scrollTransform: getComputedStyle(scroll).transform,
          directChild: this.parentElement === row,
        },
      });
      effect.finished.then(
        () =>
          window.chatCompletions.push({
            id,
            target,
            connected: this.isConnected,
            transform: getComputedStyle(this).transform,
          }),
        () => {},
      );
      return effect;
    };
  });
}

const ENTER = [
  { opacity: 0, transform: 'translateY(3px) scale(0.98)' },
  { opacity: 1, transform: 'none' },
];
// Others' arrivals enter over --motion-enter. This page's own send entered as its pending row;
// its saved row firms up from 70% over --motion-fast, or finishes an entrance still running.
async function assertArrival(page, id, { own = false } = {}) {
  await page.waitForFunction(
    (id) => window.chatCompletions.some((item) => item.id === id && item.target === 'message-body'),
    id,
  );
  const effects = await page.evaluate(
    (id) => window.chatEffects.filter((item) => item.id === id),
    id,
  );
  assert.deepEqual(
    effects.map((item) => item.target),
    ['person-avatar', 'message-body'],
    'animate only the direct avatar and body, once each',
  );
  for (const effect of effects) {
    if (own && effect.options.duration === 120)
      assert.deepEqual(effect.frames, [{ opacity: 0.7 }, { opacity: 1 }]);
    else {
      assert.deepEqual(effect.frames, ENTER);
      assert.equal(effect.options.duration, 240);
      assert.ok(effect.options.delay <= 0, own ? 'continues the entrance' : 'starts at once');
      if (!own) assert.equal(effect.options.delay, 0);
    }
    assert.equal(effect.options.easing, 'cubic-bezier(0.23, 1, 0.32, 1)');
    assert.equal(effect.after.directChild, true);
    assert.deepEqual(
      effect.after.row,
      effect.before.row,
      'arrival motion leaves the message article geometry stable',
    );
    assert.deepEqual(
      effect.after.scroll,
      effect.before.scroll,
      'arrival motion leaves the scroll container geometry stable',
    );
    assert.equal(
      effect.after.scrollTop,
      effect.before.scrollTop,
      'starting an animation never scrolls the transcript',
    );
    assert.equal(effect.after.rowTransform, 'none');
    assert.equal(effect.after.scrollTransform, 'none');
  }
  const completed = await page.evaluate(
    (id) => window.chatCompletions.find((item) => item.id === id && item.target === 'message-body'),
    id,
  );
  assert.equal(completed.connected, true, 'refreshes preserve the animated message content');
  assert.equal(
    completed.transform,
    'none',
    'completion leaves no transform affecting message actions',
  );
}

const arrivalCount = (page, id) =>
  page.evaluate(
    (id) =>
      window.chatEffects.filter((item) => item.id === id && item.target === 'message-body').length,
    id,
  );

test(
  'live arrivals and thread opening animate once; ordinary refreshes and reduced motion stay still',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, muse, grok, team } = f;
    await trackMotion(page);
    const initial = await f.send(muse.token.token, 'Existing context', { thread_id: team.id });
    await f.start();
    assert.deepEqual(await page.evaluate(() => window.chatEffects), []);
    const fresh = await f.send(grok.token.token, 'A new update arriving live', {
      thread_id: team.id,
    });
    await assertArrival(page, fresh.id);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await waitForAppIdle(page);
    assert.equal(await arrivalCount(page, fresh.id), 1);
    assert.equal(await arrivalCount(page, initial.id), 0);
    await page.locator(`[data-action="open-topic"][data-id="${fresh.id}"]`).click();
    await page.locator('#topic-root .message').waitFor();
    assert.equal(
      await page.evaluate(
        () => window.chatEffects.filter((item) => item.id === 'topic-panel').length,
      ),
      1,
    );
    const reply = await f.send(muse.token.token, 'A new thread reply', {
      thread_id: team.id,
      reply_to: fresh.id,
    });
    await assertArrival(page, reply.id);
    await page.locator('#topic-message').fill('A reply sent from this app');
    const sending = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/v1/messages' &&
        response.request().method() === 'POST',
    );
    await page.locator('#topic-message').press('Enter');
    const sent = (await (await sending).json()).message;
    assert.equal(sent.reply_to, fresh.id, 'browser replies attach directly to the thread root');
    assert.equal(
      await page
        .locator('#topic-messages [data-action="reply"],#topic-messages .reply-quote')
        .count(),
      0,
    );
    await assertArrival(page, sent.id, { own: true });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const quiet = await f.send(grok.token.token, 'Respect reduced motion', {
      thread_id: team.id,
      reply_to: fresh.id,
    });
    await page.locator(`#topic-messages .message[data-message="${quiet.id}"]`).waitFor();
    assert.equal(await arrivalCount(page, quiet.id), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight + 1));
  },
);

test(
  'live DM arrivals animate once without moving the article or interrupting a draft',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, owner, muse } = f;
    await trackMotion(page);
    const initial = await f.send(muse.token.token, 'Existing direct conversation', {
      to: [owner.principal.id],
    });
    await f.start('thread=' + initial.thread_id);
    assert.equal(await arrivalCount(page, initial.id), 0);
    await page.locator('#main-message').fill('Keep composing this reply');
    const fresh = await f.send(muse.token.token, 'A new direct message', {
      thread_id: initial.thread_id,
    });
    await assertArrival(page, fresh.id);
    assert.equal(await page.locator('#main-message').inputValue(), 'Keep composing this reply');
    assert.equal(await page.locator('#topic-panel').isHidden(), true);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await waitForAppIdle(page);
    assert.equal(await arrivalCount(page, fresh.id), 1);
  },
);

test(
  'offscreen arrivals preserve the reading anchor and never replay when scrolled into view',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, owner, muse, team } = f;
    await trackMotion(page);
    for (let index = 0; index < 12; index++)
      await f.send(
        owner.access_key,
        `Earlier message ${index}. ` + 'Context to keep reading. '.repeat(30),
        { thread_id: team.id },
      );
    await f.start();
    const anchor = await page.evaluate(async () => {
      const scroll = document.getElementById('message-scroll');
      scroll.scrollTop = 180;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const top = scroll.getBoundingClientRect().top;
      const row = [...scroll.querySelectorAll('.message[data-message]')].find(
        (element) => element.getBoundingClientRect().bottom > top,
      );
      return {
        id: row.dataset.message,
        offset: row.getBoundingClientRect().top - top,
        scrollTop: scroll.scrollTop,
      };
    });
    const fresh = await f.send(muse.token.token, 'An update below the visible transcript', {
      thread_id: team.id,
    });
    await page.locator(`#messages .message[data-message="${fresh.id}"]`).waitFor();
    await waitForAppIdle(page);
    const position = await page.evaluate(
      ({ anchor, id }) => {
        const scroll = document.getElementById('message-scroll'),
          pane = scroll.getBoundingClientRect();
        const row = scroll.querySelector(`.message[data-message="${anchor.id}"]`),
          fresh = scroll.querySelector(`.message[data-message="${id}"]`);
        return {
          shift: row.getBoundingClientRect().top - pane.top - anchor.offset,
          scrollTop: scroll.scrollTop,
          offscreen: fresh.getBoundingClientRect().top >= pane.bottom,
        };
      },
      { anchor, id: fresh.id },
    );
    assert.equal(position.offscreen, true);
    assert.ok(
      Math.abs(position.shift) <= 2,
      'the current message stays at the same reading offset',
    );
    assert.ok(
      Math.abs(position.scrollTop - anchor.scrollTop) <= 2,
      'an offscreen arrival cannot scroll the reader',
    );
    assert.equal(await arrivalCount(page, fresh.id), 0);
    assert.equal(await page.locator('#jump-latest').isVisible(), true);
    await page.locator('#jump-latest').click();
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await waitForAppIdle(page);
    assert.equal(
      await arrivalCount(page, fresh.id),
      0,
      'the offscreen arrival was already added to the motion baseline',
    );
  },
);
