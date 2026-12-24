import assert from 'node:assert/strict';
import { browserTest, waitForAppIdle } from '../../helpers/native-browser.mjs';

browserTest(
  'Cmd/Ctrl+K quick search finds messages across channels and DMs and jumps straight to the match',
  { timeout: 45000 },
  async (f) => {
    const { page, owner, muse } = f;
    await f.send(owner, 'Routine Team kickoff update', { thread_id: 'thr_team' });
    const dm = await f.send(muse, 'Here is the quantum benchmark summary you requested', {
      to: [owner.principal.id],
    });
    const teamRoot = await f.send(owner, 'Release planning thread', { thread_id: 'thr_team' });
    const teamReply = await f.send(muse, 'Confirmed: quantum latency dropped by 40 percent', {
      thread_id: 'thr_team',
      reply_to: teamRoot.id,
    });

    await f.start();
    await waitForAppIdle(page);

    // Open search with Ctrl+K (works cross-platform in headless Chromium).
    await page.keyboard.press('Control+k');
    const dialog = page.locator('#search-dialog');
    await dialog.waitFor({ state: 'visible' });

    await page.locator('#search-input').fill('quantum');
    await page.waitForFunction(
      () => document.querySelectorAll('#search-results .search-result').length === 2,
    );
    // A screen reader hears how many matches there are and which one is chosen.
    const input = page.getByRole('combobox', { name: 'Search messages' });
    assert.equal(await page.locator('#search-status').textContent(), '2 matching messages');
    const active = () =>
      input.evaluate(
        (node) =>
          document.getElementById(node.getAttribute('aria-activedescendant'))?.dataset.message,
      );
    const newest = await active();
    await input.press('ArrowDown');
    assert.deepEqual([newest, await active()].sort(), [dm.id, teamReply.id].sort());
    // Highlighted <mark> elements appear without raw HTML injection.
    assert.ok((await dialog.locator('.search-result mark').count()) >= 2);

    // Enter right after an edit must not open a match for the previous words.
    await page.evaluate(() => {
      const input = document.querySelector('#search-input');
      input.value = 'quantum latency';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    assert.equal(await dialog.evaluate((node) => node.open), true);
    await page.waitForFunction(
      () => document.querySelectorAll('#search-results .search-result').length === 1,
    );

    // The remaining match is a Team reply; pressing Enter opens its thread.
    await page.locator('#search-input').press('Enter');
    await dialog.waitFor({ state: 'hidden' });
    await page
      .locator(`#topic-messages .message[data-message="${teamReply.id}"]`)
      .waitFor({ state: 'visible' });

    // Open search via the sidebar magnifying-glass button and jump to the DM result.
    await page.locator('#open-search').click();
    await dialog.waitFor({ state: 'visible' });
    await page.locator('#search-input').fill('benchmark');
    await dialog.locator(`.search-result[data-message="${dm.id}"]`).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.locator(`#messages .message[data-message="${dm.id}"]`).waitFor({ state: 'visible' });

    // Closing during a request drops it, so reopening must search again.
    let stalled;
    const requested = new Promise((resolve) => (stalled = resolve));
    await page.route('**/api/v1/search?*', (route) => stalled(route));
    await page.locator('#open-search').click();
    await page.locator('#search-input').fill('kickoff');
    const pending = await requested;
    await page.locator('#search-close').click();
    await dialog.waitFor({ state: 'hidden' });
    await pending.abort();
    await page.unroute('**/api/v1/search?*');
    await page.locator('#open-search').click();
    await dialog
      .locator('.search-result.is-active', { hasText: 'kickoff' })
      .waitFor({ state: 'visible', timeout: 5000 });
  },
);
