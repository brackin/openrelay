import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture, waitForAppIdle } from '../../helpers/native-browser.mjs';

async function bounds(locator) {
  return locator.evaluate((element) => element.getBoundingClientRect().toJSON());
}
function separate(a, b, label) {
  assert.ok(
    a.right <= b.left + 1 ||
      b.right <= a.left + 1 ||
      a.bottom <= b.top + 1 ||
      b.bottom <= a.top + 1,
    label,
  );
}

test(
  'phone message actions share one floating bar that takes no space and crowds nothing',
  { timeout: 60000 },
  async (t) => {
    const f = await nativeBrowserFixture(t),
      { page, owner, team } = f;
    const first = await f.send(owner.access_key, 'The launch checklist is ready.', {
      thread_id: team.id,
    });
    const second = await f.send(owner.access_key, 'Please check the final copy.', {
      thread_id: team.id,
    });
    const discussion = await f.send(f.muse.token.token, 'A separate discussion.', {
      thread_id: team.id,
    });
    const reply = await f.send(owner.access_key, 'First reply.', {
      thread_id: team.id,
      reply_to: discussion.id,
    });
    const continuation = await f.send(owner.access_key, 'One more detail.', {
      thread_id: team.id,
      reply_to: discussion.id,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await f.start();

    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      const menu = page.locator('#open-nav'),
        glyph = menu.locator('svg');
      assert.equal(await glyph.isVisible(), true, 'menu artwork is independent of font fallback');
      assert.ok((await bounds(glyph)).width >= 20);
      assert.ok((await bounds(menu)).width >= 44 && (await bounds(menu)).height >= 44);
      for (const message of [first, second, discussion]) {
        const row = page.locator(`#messages > .topic-entry[data-message="${message.id}"]`);
        const task = await bounds(row.locator('.message-task-touch'));
        const reaction = await bounds(row.locator('.reaction-add-inline'));
        const actions = await bounds(row.locator('.message-reactions'));
        const body = await bounds(row.locator('.message'));
        assert.equal(task.height, 44);
        assert.equal(task.width, 44);
        assert.ok(Math.abs(task.top - reaction.top) < 1, 'reaction and task actions share one bar');
        assert.equal(actions.height, 0, 'the actions take no space in the row');
        // Hidden, the bar waits 4px below where it shows.
        assert.ok(task.bottom <= body.top + 8, 'the bar floats above the message');
        separate(task, reaction, 'reaction and task targets do not overlap');
        separate(
          task,
          await bounds(row.locator('.reply-count')),
          'task and reply targets do not overlap',
        );
        if (await row.evaluate((element) => element.classList.contains('is-continuation')))
          separate(
            task,
            await bounds(row.locator('.message-meta')),
            'continuation receipt/time do not collide with task',
          );
        assert.ok(task.left >= 0 && task.right <= width);
        assert.equal(await row.locator('.message-task-desktop').isVisible(), false);
      }
      assert.equal(
        await page
          .locator(`#messages > .topic-entry[data-message="${second.id}"]`)
          .evaluate((element) => element.classList.contains('is-continuation')),
        true,
        'the test exercises grouped messages',
      );
      await page.locator(`[data-action="open-topic"][data-id="${discussion.id}"]`).click();
      await page.locator(`#topic-messages [data-message="${continuation.id}"]`).waitFor();
      for (const message of [reply, continuation]) {
        const row = page.locator(`#topic-messages [data-message="${message.id}"]`);
        const task = await bounds(row.locator('.message-task-touch'));
        const reaction = await bounds(row.locator('.reaction-add-inline'));
        assert.ok(Math.abs(task.top - reaction.top) < 1);
        separate(task, reaction, 'thread actions do not overlap');
        assert.ok(task.right <= width && task.height >= 44);
      }
      // A tap shows a message's actions; then they work.
      await page
        .locator(`#topic-messages [data-message="${continuation.id}"] .message-text`)
        .click();
      await page
        .locator(`#topic-messages [data-message="${continuation.id}"] .message-task-touch`)
        .click();
      await page.getByRole('dialog', { name: 'New task', exact: true }).waitFor();
      await page.keyboard.press('Escape');
      await page.locator('.task-dialog').waitFor({ state: 'hidden' });
      await page.locator('#close-topic').click();
    }

    await page.setViewportSize({ width: 1280, height: 900 });
    const desktop = page.locator(`#messages > .topic-entry[data-message="${second.id}"]`);
    assert.equal(await desktop.locator('.message-task-touch').isVisible(), false);
    await desktop.hover();
    await desktop.locator('.message-task-desktop').click();
    await page.getByRole('dialog', { name: 'New task', exact: true }).waitFor();
    await page.keyboard.press('Escape');
    assert.equal(
      (await f.api('/tasks', owner.access_key)).items.length,
      0,
      'opening task creation never creates a task',
    );
  },
);

test(
  'phone navigation expanded state follows the drawer across workspace views',
  { timeout: 45000 },
  async (t) => {
    const f = await nativeBrowserFixture(t),
      { page } = f;
    await page.setViewportSize({ width: 390, height: 844 });
    await f.start();
    let menu = '#open-nav';
    for (const [link, nextMenu] of [
      ['#tasks-link', '#tasks-open-nav'],
      ['#inbox-link', '#inbox-open-nav'],
      ['#team-link', '#open-nav'],
    ]) {
      await page.locator(menu).click();
      assert.equal(await page.locator(menu).getAttribute('aria-expanded'), 'true');
      await page.locator(link).click();
      await waitForAppIdle(page);
      await page.locator(nextMenu).waitFor({ state: 'visible' });
      assert.equal(await page.locator(nextMenu).getAttribute('aria-expanded'), 'false');
      assert.equal(
        await page
          .locator('#workspace')
          .evaluate((element) => element.classList.contains('nav-open')),
        false,
      );
      menu = nextMenu;
    }
  },
);
