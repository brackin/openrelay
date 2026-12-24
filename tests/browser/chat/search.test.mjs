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
    const results = dialog.locator('.search-result');
    await page.waitForFunction(
      () => document.querySelectorAll('#search-results .search-result').length === 2,
    );
    // Highlighted <mark> elements appear without raw HTML injection.
    assert.ok((await dialog.locator('.search-result mark').count()) >= 2);

    // First result is newest (the Team thread reply); pressing Enter opens that reply thread.
    await page.locator('#search-input').press('Enter');
    await dialog.waitFor({ state: 'hidden' });
    await page
      .locator(`#topic-messages .message[data-message="${teamReply.id}"]`)
      .waitFor({ state: 'visible' });

    // Open search via the sidebar magnifying-glass button and jump to the DM result.
    await page.locator('#open-search').click();
    await dialog.waitFor({ state: 'visible' });
    await page.locator('#search-input').fill('benchmark');
    await page.waitForFunction(
      () => document.querySelectorAll('#search-results .search-result').length === 1,
    );
    await results.first().click();
    await dialog.waitFor({ state: 'hidden' });
    await page.locator(`#messages .message[data-message="${dm.id}"]`).waitFor({ state: 'visible' });
  },
);
