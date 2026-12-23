import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture } from '../../helpers/native-browser.mjs';

async function fixture(t) {
  const f = await nativeBrowserFixture(t);
  await f.page.addInitScript(() => {
    window.surfaceEffects = [];
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (frames, options) {
      window.surfaceEffects.push({
        id: this.id,
        className: this.className,
        message: this.dataset.message,
        frames,
        duration: options.duration,
      });
      const animation = animate.call(this, frames, options);
      // Hold menu reveals so dismissal is tested during motion even on a busy runner.
      if (this.id === 'main-targets') animation.pause();
      return animation;
    };
  });
  return f;
}

for (const width of [1440, 390])
  test(
    `recipient menus dismiss predictably and remain usable at ${width}px`,
    { timeout: 30000 },
    async (t) => {
      const f = await fixture(t),
        { page } = f;
      page.setDefaultTimeout(6000);
      await page.setViewportSize({ width, height: 844 });
      await f.start();
      const menu = page.locator('#main-attention'),
        summary = menu.locator('summary');
      await summary.click();
      await page.waitForFunction(() =>
        window.surfaceEffects.some((effect) => effect.id === 'main-targets'),
      );
      const bounds = await page.locator('#main-targets').boundingBox();
      assert.ok(
        bounds.x >= 0 &&
          bounds.y >= 0 &&
          bounds.x + bounds.width <= width &&
          bounds.y + bounds.height <= 844,
      );
      await page.locator('#main-targets').getByLabel('Muse', { exact: true }).check();
      assert.equal(
        await menu.getAttribute('open'),
        '',
        'choosing a recipient keeps the menu available for another choice',
      );
      assert.equal(
        await page.locator('#main-targets').evaluate((element) => element.getAnimations().length),
        1,
      );
      const remainingEffects = await page.evaluate(() => {
        document.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        );
        return document.querySelector('#main-targets').getAnimations().length;
      });
      assert.equal(
        remainingEffects,
        0,
        'dismissal cancels motion in the same input event, before the queued toggle',
      );
      assert.equal(await menu.getAttribute('open'), null);
      assert.equal(await summary.evaluate((element) => document.activeElement === element), true);
      assert.equal(
        await page.locator('#main-targets').evaluate((element) => element.getAnimations().length),
        0,
      );
      await summary.click();
      const input = page.locator('#main-message'),
        inputBounds = await input.boundingBox();
      await input.click({ position: { x: inputBounds.width - 12, y: 10 } });
      assert.equal(
        await menu.getAttribute('open'),
        null,
        'outside input dismisses without taking focus',
      );
      assert.equal(
        await page
          .locator('#main-message')
          .evaluate((element) => document.activeElement === element),
        true,
      );
      await summary.click();
      await page.locator('#main-message').focus();
      assert.equal(await menu.getAttribute('open'), null, 'keyboard focus leaving dismisses too');
      assert.equal(
        await page.locator('#main-attention-label').innerText(),
        'Notify: Muse',
        'dismissal preserves the recipient choice',
      );
      await page.emulateMedia({ reducedMotion: 'reduce' });
      const before = await page.evaluate(() => window.surfaceEffects.length);
      await summary.click();
      assert.equal(await menu.getAttribute('open'), '');
      assert.equal(await page.evaluate(() => window.surfaceEffects.length), before);
      assert.equal(
        await page
          .locator('.attention-chevron')
          .first()
          .evaluate((element) => getComputedStyle(element).transitionDuration),
        '0s',
      );
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    },
  );

test(
  'mention suggestions reveal once, retain keyboard focus and dismiss immediately',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await f.start();
    const input = page.locator('#main-message');
    await input.pressSequentially('@');
    await page.locator('.mention-picker:visible').waitFor();
    const first = await page.evaluate(
      () => window.surfaceEffects.filter((effect) => effect.className === 'mention-picker').length,
    );
    assert.equal(first, 1);
    await input.pressSequentially('Mu');
    assert.equal(
      await page.evaluate(
        () =>
          window.surfaceEffects.filter((effect) => effect.className === 'mention-picker').length,
      ),
      first,
      'filtering does not replay the reveal',
    );
    assert.equal(await input.evaluate((element) => document.activeElement === element), true);
    await input.press('Escape');
    assert.equal(await page.locator('.mention-picker:visible').count(), 0);
    assert.equal(
      await page
        .locator('.mention-picker')
        .first()
        .evaluate((element) => element.getAnimations().length),
      0,
    );
  },
);

test(
  'a live update leaves a selected message and its reading position still',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const original = await f.send(
      f.muse.token.token,
      'Keep this text selected while a reply arrives.',
      { thread_id: f.team.id },
    );
    await f.start();
    const before = await page
      .locator(`.message[data-message="${original.id}"] .message-text`)
      .evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
        return { text: getSelection().toString(), top: element.getBoundingClientRect().top };
      });
    const incoming = await f.send(
      f.grok.token.token,
      'Arriving without distracting someone who is copying.',
      { thread_id: f.team.id },
    );
    await page.locator(`.message[data-message="${incoming.id}"]`).waitFor();
    assert.equal(
      await page.evaluate(
        (id) => window.surfaceEffects.some((effect) => effect.message === id),
        incoming.id,
      ),
      false,
    );
    const after = await page
      .locator(`.message[data-message="${original.id}"] .message-text`)
      .evaluate((element) => ({
        text: getSelection().toString(),
        top: element.getBoundingClientRect().top,
      }));
    assert.deepEqual(after, before);
  },
);
