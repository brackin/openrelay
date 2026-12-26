import assert from 'node:assert/strict';
import { test } from 'node:test';
import { componentPage } from '../../helpers/browser.mjs';
import { browserTest } from '../../helpers/native-browser.mjs';

test('folding measures the batch before writing and leaves unchanged controls alone', async (t) => {
  const page = await componentPage(
    t,
    `<!doctype html><link rel="stylesheet" href="/styles/chat-messages.css">
    <main style="width: 400px">
      <div class="message-text"><div style="height:337px"></div></div>
      <div class="message-text"><div style="height:336px"></div></div>
      <div class="message-text"><div style="height:500px"></div></div>
    </main>`,
  );
  const result = await page.evaluate(async () => {
    const released = [];
    window.ResizeObserver = class extends ResizeObserver {
      unobserve(target) {
        released.push(target.dataset.collapseId);
        super.unobserve(target);
      }
    };
    const { collapseLong } = await import('/messages/message-collapse.js');
    const main = document.querySelector('main');
    const messages = [...main.children];
    const reads = [];
    const height = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight').get;
    for (const [i, message] of messages.entries()) {
      Object.defineProperty(message, 'scrollHeight', {
        get() {
          reads.push(main.querySelectorAll('.message-expand').length);
          return height.call(this);
        },
      });
      collapseLong(message, String(i));
    }
    const frame = () => new Promise(requestAnimationFrame);
    await frame();
    await frame();
    const initial = reads.splice(0, messages.length);
    const states = messages.map((message) => message.getAttribute('data-collapsed'));
    const changes = [];
    const mutations = new MutationObserver((records) => changes.push(...records));
    mutations.observe(main, {
      subtree: true,
      childList: true,
      attributeFilter: ['data-collapsed', 'aria-expanded'],
    });
    reads.length = 0;
    main.style.width = '320px';
    await frame();
    await frame();
    mutations.disconnect();
    const resized = reads.splice(0);
    messages[0].remove();
    await frame();
    await frame();
    return { initial, states, resized, writes: changes.length, released, reads };
  });
  assert.deepEqual(result.initial, [0, 0, 0], 'no toggle inserted between height reads');
  assert.deepEqual(result.states, ['true', null, 'true']);
  assert.ok(result.resized.length >= 3, 'the width change reached the observer');
  assert.equal(result.writes, 0);
  assert.deepEqual(result.released, ['0']);
  assert.deepEqual(result.reads, [], 'a detached row needs no measurement');
});

browserTest(
  'wrapping keeps the reader’s choice and folding reveals the row',
  { timeout: 45000 },
  async ({ page, send, muse, start }) => {
    const text = Array(12)
      .fill('Review the updated labels and check the narrow layout.')
      .join('\n');
    await send(muse, text);
    // Leave room below the row so clamping to the end cannot reveal its top.
    for (let i = 1; i <= 10; i++) await send(muse, 'Update ' + i);
    await start();
    const message = page.locator('#messages .message-text').first();
    const top = () =>
      message.evaluate(
        (element) =>
          element.getBoundingClientRect().top -
          element.closest('.message-scroll').getBoundingClientRect().top,
      );
    const toggle = page.locator('#messages .message-expand');
    const narrow = { width: 360, height: 630 };
    assert.equal(await toggle.count(), 0);
    await page.setViewportSize(narrow);
    await page.getByRole('button', { name: 'Show more', expanded: false }).press('Enter');
    assert.equal(await message.getAttribute('data-collapsed'), 'false');
    await page.setViewportSize({ width: 1280, height: 900 });
    await toggle.waitFor({ state: 'detached' });
    assert.equal(await message.getAttribute('data-collapsed'), null);
    await page.setViewportSize(narrow);
    const less = page.getByRole('button', { name: 'Show less', expanded: true });
    await less.evaluate((button) => button.scrollIntoView({ block: 'start' }));
    assert.ok((await top()) < 0);
    await less.press('Space');
    assert.equal(await message.getAttribute('data-collapsed'), 'true');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.ok((await top()) >= -1);
  },
);
