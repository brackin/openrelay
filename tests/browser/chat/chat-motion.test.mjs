import assert from 'node:assert/strict';
import { sendWithEnter } from '../../helpers/chat-browser.mjs';
import { settleLayout } from '../../helpers/browser.mjs';
import {
  browserTest,
  waitForAppIdle,
  dispatchOnline,
  topicButton,
} from '../../helpers/native-browser.mjs';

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

// Core tests cover keyframes and timing. Here the real browser verifies geometry and selection.
async function assertArrival(page, id) {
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

browserTest(
  'live arrivals and thread opening animate once; ordinary refreshes and reduced motion stay still',
  async ({ page, muse, grok, codex, send, start }) => {
    await trackMotion(page);
    const initial = await send(muse, 'Existing context');
    await start();
    assert.deepEqual(await page.evaluate(() => window.chatEffects), []);
    const original = page.locator(`#messages .message[data-message="${initial.id}"] .message-text`);
    const top = await original.evaluate((element) => {
      getSelection().selectAllChildren(element);
      return element.getBoundingClientRect().top;
    });
    const alongside = await send(codex, 'Do not interrupt a selection');
    await page.locator(`#messages .message[data-message="${alongside.id}"]`).waitFor();
    assert.equal(await arrivalCount(page, alongside.id), 0);
    assert.equal(await page.evaluate(() => getSelection().toString()), initial.content);
    assert.equal(await original.evaluate((element) => element.getBoundingClientRect().top), top);
    await page.evaluate(() => getSelection().removeAllRanges());

    const fresh = await send(grok, 'A new update arriving live');
    await assertArrival(page, fresh.id);
    await dispatchOnline(page);
    await waitForAppIdle(page);
    assert.equal(await arrivalCount(page, fresh.id), 1);
    assert.equal(await arrivalCount(page, initial.id), 0);
    await topicButton(page, fresh).click();
    await page.locator('#topic-root .message').waitFor();
    assert.equal(
      await page.evaluate(
        () => window.chatEffects.filter((item) => item.id === 'topic-panel').length,
      ),
      1,
    );
    const reply = await send(muse, 'A new thread reply', {
      reply_to: fresh.id,
    });
    await assertArrival(page, reply.id);
    await page.locator('#topic-message').fill('A reply sent from this app');
    const sent = await sendWithEnter(page, '#topic-message');
    await assertArrival(page, sent.id);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const quiet = await send(grok, 'Respect reduced motion', {
      reply_to: fresh.id,
    });
    await page.locator(`#topic-messages .message[data-message="${quiet.id}"]`).waitFor();
    assert.equal(await arrivalCount(page, quiet.id), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight + 1));
  },
);

browserTest(
  'live DM arrivals animate once without moving the article or interrupting a draft',
  async ({ page, owner, muse, send, start }) => {
    await trackMotion(page);
    const initial = await send(muse, 'Existing direct conversation', {
      to: [owner.principal.id],
    });
    await start('thread=' + initial.thread_id);
    assert.equal(await arrivalCount(page, initial.id), 0);
    await page.locator('#main-message').fill('Keep composing this reply');
    const fresh = await send(muse, 'A new direct message', {
      thread_id: initial.thread_id,
    });
    await assertArrival(page, fresh.id);
    assert.equal(await page.locator('#main-message').inputValue(), 'Keep composing this reply');
    assert.equal(await page.locator('#topic-panel').isHidden(), true);
    await dispatchOnline(page);
    await waitForAppIdle(page);
    assert.equal(await arrivalCount(page, fresh.id), 1);
  },
);

browserTest(
  'offscreen arrivals preserve the reading anchor and never replay after jumping to latest',
  async ({ page, owner, muse, send, start }) => {
    await trackMotion(page);
    for (let index = 0; index < 12; index++)
      await send(owner, `Earlier message ${index}. ` + 'Context to keep reading. '.repeat(30));
    await start();
    const jump = page.locator('#jump-latest'),
      scroll = page.locator('#message-scroll');
    assert.equal(await jump.isHidden(), true);
    const paneBefore = await scroll.boundingBox();
    await scroll.evaluate((element) => {
      element.scrollTop = element.scrollHeight - element.clientHeight * 2.5;
    });
    await jump.waitFor();
    assert.equal(await jump.getAttribute('aria-label'), 'Jump to latest');
    assert.equal(await jump.locator('[data-jump-count]').isHidden(), true, 'an arrow alone');
    assert.deepEqual(await scroll.boundingBox(), paneBefore, 'it never resizes the transcript');
    const box = await jump.boundingBox();
    assert.ok(
      box.y + box.height < paneBefore.y + paneBefore.height,
      'it floats over the transcript',
    );
    const anchor = await scroll.evaluate((scroll) => {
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
    const fresh = await send(muse, 'An update below the visible transcript');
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
    await jump.click();
    await jump.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => {
      const element = document.querySelector('#message-scroll');
      return element.scrollHeight - element.scrollTop - element.clientHeight < 5;
    });
    await dispatchOnline(page);
    await waitForAppIdle(page);
    assert.equal(
      await arrivalCount(page, fresh.id),
      0,
      'the offscreen arrival was already added to the motion baseline',
    );
    await scroll.evaluate((element) => {
      element.scrollTop = element.scrollHeight - element.clientHeight * 1.5;
    });
    await settleLayout(page);
    assert.equal(await jump.isHidden(), true, 'within a screen of the end it stays hidden');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await scroll.evaluate((element) => {
      element.scrollTop = 0;
    });
    await jump.waitFor();
    await jump.click();
    assert.ok(
      await scroll.evaluate(
        (element) => element.scrollHeight - element.scrollTop - element.clientHeight < 5,
      ),
      'reduced motion jumps at once',
    );
  },
);
