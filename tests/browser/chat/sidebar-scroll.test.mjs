import assert from 'node:assert/strict';
import { browserTest, topicButton, waitForAppIdle } from '../../helpers/native-browser.mjs';

async function wheel(page, selector, deltaY, scrollTarget) {
  const box = await page.locator(selector).boundingBox();
  assert.ok(box, selector + ' is visible');
  await page.mouse.move(box.x + Math.min(box.width / 2, 80), box.y + box.height / 2);
  // Playwright returns before the compositor has applied the wheel event.
  // Even a wheel at the end of a pane must arrive before checking containment.
  await page.evaluate(() => {
    window.wheelFrame = new Promise((resolve) =>
      addEventListener('wheel', () => requestAnimationFrame(() => requestAnimationFrame(resolve)), {
        once: true,
        capture: true,
        passive: true,
      }),
    );
  });
  await page.mouse.wheel(0, deltaY);
  await page.evaluate(() => window.wheelFrame);
  if (scrollTarget)
    await page.waitForFunction(
      (target) => (target === 'page' ? scrollY : document.querySelector(target).scrollTop) > 0,
      scrollTarget,
      { timeout: 3000 },
    );
}
async function assertAppFits(page, label) {
  const result = await page.evaluate(() => ({
    top: scrollY,
    height: innerHeight,
    total: document.documentElement.scrollHeight,
    workspace: document.querySelector('#workspace').getBoundingClientRect().bottom,
    sidebar: document.querySelector('#sidebar').getBoundingClientRect().bottom,
    composer: document.querySelector('#main-composer').getBoundingClientRect().bottom,
  }));
  assert.equal(result.top, 0, label + ' must not scroll the page: ' + JSON.stringify(result));
  assert.ok(
    result.total <= result.height + 1,
    label + ' must fit the viewport: ' + JSON.stringify(result),
  );
  assert.ok(
    result.workspace <= result.height + 1,
    label + ' workspace must fit: ' + JSON.stringify(result),
  );
}

browserTest(
  'sidebar wheel scrolling stays within chat on desktop, short windows and mobile',
  { timeout: 60000 },
  async ({ page, owner, muse, send, api, start }) => {
    const root = await send(muse, 'Long discussion\n' + 'Context line.\n'.repeat(100));
    await send(muse, 'A long reply\n' + 'Reply context.\n'.repeat(100), {
      reply_to: root.id,
    });
    // Long messages fold, so medium ones under the fold keep both transcripts taller than the window.
    for (let i = 0; i < 4; i++) {
      await send(muse, 'Channel notes\n' + 'More context.\n'.repeat(11));
      await send(muse, 'Reply notes\n' + 'More context.\n'.repeat(11), {
        reply_to: root.id,
      });
    }
    for (let i = 0; i < 18; i++) {
      const agent = await api('/agents', owner.access_key, { name: 'Scroll fixture ' + i });
      await send(agent, 'Sidebar message ' + i, { to: [owner.principal.id] });
    }
    await page.setViewportSize({ width: 1280, height: 600 });
    await start();
    for (const viewport of [
      { width: 1280, height: 600 },
      { width: 1280, height: 400 },
      { width: 700, height: 600 },
      { width: 390, height: 500 },
    ]) {
      await page.setViewportSize(viewport);
      const mobile = await page.locator('#open-nav').isVisible();
      if (mobile) await page.locator('#open-nav').click();
      const label = viewport.width + 'x' + viewport.height;
      await assertAppFits(page, label);
      await page.locator('.sidebar-lists').evaluate((element) => {
        element.scrollTop = 0;
      });
      await wheel(page, '.sidebar-lists', 400, '.sidebar-lists');
      assert.ok(
        await page.locator('.sidebar-lists').evaluate((element) => element.scrollTop > 0),
        label +
          ' list must scroll independently: ' +
          JSON.stringify(
            await page.evaluate(() =>
              [...document.querySelector('#sidebar').children].map((e) => ({
                id: e.id,
                cls: e.className,
                height: e.getBoundingClientRect().height,
                top: e.getBoundingClientRect().top,
                scroll: e.scrollHeight,
                pos: e.scrollTop,
              })),
            ),
          ),
      );
      await wheel(page, '.sidebar-lists', 10000);
      await wheel(page, '.sidebar-lists', 10000);
      await page.locator('.sidebar-footer').scrollIntoViewIfNeeded();
      await wheel(page, '.sidebar-footer', 2000);
      await assertAppFits(page, label + ' at bottom');
      await wheel(page, '.sidebar-lists', -10000);
      await wheel(page, '.sidebar-lists', -10000);
      await assertAppFits(page, label + ' at top');
      if (mobile) await page.locator('#close-nav').click();
      await page.locator('#message-scroll').evaluate((element) => {
        element.scrollTop = 0;
      });
      await wheel(page, '#message-scroll', 500, '#message-scroll');
      assert.ok(
        await page.locator('#message-scroll').evaluate((element) => element.scrollTop > 0),
        label + ' messages must scroll independently',
      );
      await assertAppFits(page, label + ' messages');
    }
    await page.evaluate((id) => {
      location.hash = 'thread=thr_team&topic=' + id;
    }, root.id);
    await page.locator('#topic-messages .message').first().waitFor();
    await waitForAppIdle(page);
    await page.locator('#topic-scroll').evaluate((element) => {
      element.scrollTop = 0;
    });
    await wheel(page, '#topic-scroll', 500, '#topic-scroll');
    assert.ok(await page.locator('#topic-scroll').evaluate((element) => element.scrollTop > 0));
    await assertAppFits(page, 'mobile replies');
  },
);

browserTest(
  'long desktop names stay distinguishable in the rail and beside an open thread',
  async ({ page, app, owner, muse, grok, codex, api, send, start }) => {
    const account = 'Alexandra Campbell-Wright',
      name = 'Market Research Analyst · Americas',
      title = 'Product launch · Americas';
    app.database
      .prepare('UPDATE principals SET name=? WHERE id=?')
      .run(account, owner.principal.id);
    const agent = await api('/agents', owner.access_key, { name });
    const { thread } = await api('/channels', owner.access_key, {
      title,
      members: [muse, grok, codex].map((person) => person.principal.id),
    });
    const root = await send(muse, 'Ready for review?', { thread_id: thread.id });
    await send(agent, 'Launch notes', { to: [owner.principal.id] });
    await page.setViewportSize({ width: 1024, height: 690 });
    await start('thread=' + thread.id);
    const clipped = (element) => element.scrollWidth > element.clientWidth;
    const ownerName = page.locator('#account-name');
    assert.equal(await ownerName.getAttribute('title'), account);
    assert.ok(await ownerName.evaluate(clipped), 'the footer keeps one line');

    const channel = page.locator('#custom-channels strong');
    assert.ok(await channel.evaluate(clipped));
    await page.locator('#team-link').press('Tab');
    assert.equal(await channel.evaluate(clipped), false, 'Tab reveals the full channel name');

    const label = page.locator('#dm-list .thread-copy strong');
    await label.hover();
    assert.ok(await label.evaluate(clipped), 'hover keeps the row compact');
    assert.equal(await label.getAttribute('title'), name + '\nLaunch notes');
    await page.locator('#new-dm').press('Tab');
    assert.equal(await label.evaluate(clipped), false, 'keyboard focus reveals the name');

    await topicButton(page, root).click();
    await page.locator('#topic-root .message').waitFor();
    assert.equal(await page.locator('#thread-title').innerText(), title);
    assert.equal(await page.locator('#thread-title').evaluate(clipped), false);
    assert.equal(await page.getByRole('group', { name: '4 members' }).isVisible(), true);

    await page.locator('#close-topic').click();
    await page.setViewportSize({ width: 320, height: 690 });
    await page.locator('#open-nav').click();
    assert.equal(await channel.evaluate(clipped), false);
    assert.equal(
      await label.evaluate(clipped),
      false,
      'a phone has no hover to reveal a long name',
    );
  },
);

browserTest(
  'sign-in remains scrollable in short windows',
  { timeout: 30000 },
  async ({ page, base }) => {
    await page.setViewportSize({ width: 390, height: 400 });
    await page.goto(base + '/');
    await page.locator('#auth-form').waitFor();
    await wheel(page, '#auth-title', 800, 'page');
    assert.ok(await page.evaluate(() => scrollY > 0), 'sign-in content must remain reachable');
    await page.locator('#auth-submit').scrollIntoViewIfNeeded();
    const bottom = await page
      .locator('#auth-submit')
      .evaluate((element) => element.getBoundingClientRect().bottom);
    assert.ok(bottom <= 400);
  },
);
