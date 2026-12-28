import assert from 'node:assert/strict';
import {
  browserTest,
  holdRequest,
  routeOnce,
  waitForAppIdle,
} from '../../helpers/native-browser.mjs';

browserTest(
  'Cmd/Ctrl+K quick search finds messages across channels and DMs and jumps straight to the match',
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
    const reply = dialog.locator(`.search-result[data-message="${teamReply.id}"]`);
    assert.match(await reply.locator('.search-result-thread').innerText(), /#Team · in thread/);
    assert.equal((await reply.locator('.avatar').boundingBox()).width, 28);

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

browserTest(
  'an older search jump cannot steal focus from a later result in the same thread',
  async ({ page, owner, muse, send, start }) => {
    const root = await send(owner, 'Planning');
    const reply = (content) => send(muse, content, { reply_to: root.id });
    const earlier = await reply('Milestone proposal');
    for (let i = 0; i < 31; i++) await reply('Review ' + i);
    const latest = await reply('Milestone agreed');
    await start('thread=thr_team&topic=' + root.id);
    const choose = async (target) => {
      await page.keyboard.press('Control+k');
      await page.locator('#search-input').fill('milestone');
      await page.locator(`.search-result[data-message="${target.id}"]`).click();
    };
    const held = await holdRequest(
      page,
      (url) =>
        url.pathname === '/api/v1/topics/' + root.id &&
        url.searchParams.get('after') === String(earlier.seq - 1),
    );
    try {
      await choose(earlier);
      await held.requested;
      await choose(latest);
      await page.locator(`#topic-messages [data-message="${latest.id}"]:focus`).waitFor();
    } finally {
      held.release();
    }
    await waitForAppIdle(page);
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.message), latest.id);
  },
);

browserTest(
  'typing a new query retires clickable results, selection and superseded requests',
  async (f) => {
    const { page } = f;
    await f.send(f.owner, 'First result');
    const current = await f.send(f.owner, 'Current result');
    await f.start();
    await page.locator('#open-search').click();
    const input = page.locator('#search-input'),
      rows = page.locator('.search-result');
    await input.fill('first');
    await rows.first().waitFor();
    const slow = await holdRequest(page, '**/api/v1/search?*');
    try {
      await input.fill('absent');
      const pending = await slow.requested;
      assert.equal(await rows.count(), 0);
      assert.equal(await input.getAttribute('aria-activedescendant'), null);
      assert.equal(await input.getAttribute('aria-expanded'), 'false');
      await Promise.all([
        page.waitForEvent('requestfailed', {
          predicate: (request) => request === pending,
          timeout: 5000,
        }),
        input.fill('current'),
      ]);
      await page.locator(`.search-result[data-message="${current.id}"]`).waitFor();
      assert.ok(pending.failure(), 'the previous search is cancelled');
    } finally {
      slow.release();
    }
    await waitForAppIdle(page);
    assert.equal(await rows.count(), 1);
    assert.equal(await rows.getAttribute('data-message'), current.id);
  },
);

browserTest(
  'search highlights the actual word prefixes including accents, punctuation and long queries',
  async (f) => {
    const { page } = f;
    const text =
      'Carton held an article for the résumé. Case studies of snakebite. Alfa bravo cider delta echo foxtrot golf hotel india.';
    await f.send(f.owner, text);
    await f.start();
    await page.locator('#open-search').click();
    const input = page.locator('#search-input');
    await input.fill('art resume snake_case alfa bravo cider delta echo foxtrot golf hotel india');
    const excerpt = page.locator('.search-result-snippet');
    await excerpt.waitFor();
    assert.equal(await excerpt.textContent(), text);
    const hits = await excerpt.locator('mark').allTextContents();
    assert.deepEqual(
      hits.map((text) => text.toLowerCase()),
      [
        'art',
        'résumé',
        'case',
        'snake',
        'alfa',
        'bravo',
        'cider',
        'delta',
        'echo',
        'foxtrot',
        'golf',
        'hotel',
        'india',
      ],
    );
  },
);

browserTest(
  'an incomplete or mismatched search response cannot impersonate an empty search',
  async (f) => {
    const { page } = f;
    await f.start();
    await page.locator('#open-search').click();
    const broken = {
      id: 'm_1',
      seq: 1,
      thread_id: '',
      sender_name: 'Sender',
      thread_title: 'Team',
      snippet: 'wrong',
    };
    for (const [query, result] of [
      ['broken', { query: 'broken', items: [broken] }],
      ['missing', { query: 'missing' }],
      ['current', { query: 'old', items: [] }],
    ]) {
      await routeOnce(page, '**/api/v1/search?*', (route) => route.fulfill({ json: result }));
      const response = page.waitForResponse('**/api/v1/search?*');
      await page.locator('#search-input').fill(query);
      await response;
      await waitForAppIdle(page);
      assert.match(await page.locator('#search-status').textContent(), /try again/i);
      assert.equal(await page.locator('.search-result').count(), 0);
    }
  },
);

browserTest(
  'earlier search results survive an interruption and open the exact older message',
  async (f) => {
    const { page } = f;
    const sent = [];
    for (let n = 0; n < 41; n++) sent.push(await f.send(f.owner, 'Checkpoint ' + n));
    await f.start();
    await page.locator('#open-search').click();
    const input = page.locator('#search-input'),
      rows = page.locator('.search-result');
    await input.fill('checkpoint');
    await rows.first().waitFor();
    assert.equal(await rows.count(), 20);
    assert.ok(
      await page.locator('#search-dialog').evaluate((dialog) => {
        const results = dialog.querySelector('.search-body');
        return (
          results.scrollHeight > results.clientHeight &&
          dialog.scrollHeight <= dialog.clientHeight + 1
        );
      }),
      'only the results scroll when a page of matches exceeds the dialog height',
    );
    const more = page.getByRole('button', { name: 'Show earlier results' });
    assert.equal(await more.count(), 1);
    await f.send(f.owner, 'Checkpoint after searching');
    await routeOnce(page, '**/api/v1/search?*', (route) => route.abort('connectionclosed'));
    await more.click();
    const retry = page.getByRole('button', { name: /try again/i });
    await retry.waitFor();
    assert.equal(await rows.count(), 20);
    await retry.click();
    await rows.nth(39).waitFor();
    assert.equal(await input.evaluate((el) => el === document.activeElement), true);
    assert.equal(await input.getAttribute('aria-activedescendant'), 'search-result-' + sent[20].id);
    await more.click();
    await rows.nth(40).waitFor();
    assert.equal(await more.count(), 0);
    assert.deepEqual(
      await rows.evaluateAll((items) => items.map((row) => row.dataset.message)),
      sent.map((m) => m.id).reverse(),
    );
    await input.press('Enter');
    // A channel root older than the loaded transcript opens in its thread.
    const oldest = page.locator(`#topic-root .message[data-message="${sent[0].id}"]`);
    await oldest.waitFor();
    assert.match(await oldest.innerText(), /Checkpoint 0/);
  },
);

browserTest(
  'search waits for text composition and stops a repeated page without losing the list',
  async (f) => {
    const { page } = f;
    for (let n = 0; n < 21; n++) await f.send(f.muse, '東京 ' + n);
    const now = Date.now();
    await page.clock.install({ time: new Date(now) });
    await page.clock.pauseAt(new Date(now + 5000));
    await f.start();
    await page.locator('#open-search').click();
    const input = page.locator('#search-input'),
      rows = page.locator('.search-result');
    const searches = [];
    page.on('request', (req) => {
      const url = new URL(req.url());
      if (url.pathname === '/api/v1/search') searches.push(url.searchParams.get('q'));
    });
    await input.fill('before composition');
    await input.dispatchEvent('compositionstart');
    await page.clock.fastForward(500);
    await waitForAppIdle(page);
    assert.deepEqual(searches, []);
    await input.evaluate((node) => {
      node.value = '東';
      node.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    });
    await page.clock.fastForward(500);
    await waitForAppIdle(page);
    assert.deepEqual(searches, []);
    await input.evaluate((node) => {
      node.value = '東京';
      node.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    });
    await page.clock.fastForward(500);
    await rows.first().waitFor();
    assert.deepEqual(searches, ['東京']);
    await routeOnce(page, '**/api/v1/search?*', (route) => {
      const url = new URL(route.request().url());
      url.searchParams.delete('before');
      return route.continue({ url: url.href });
    });
    await input.press('ArrowUp');
    await input.press('ArrowDown');
    await page
      .locator('#search-dialog')
      .getByRole('button', { name: 'Try again' })
      .waitFor({ timeout: 4000 });
    assert.equal(await rows.count(), 20);
    await input.press('ArrowDown');
    await rows.nth(20).waitFor();
    assert.equal(await rows.count(), 21);
  },
);
