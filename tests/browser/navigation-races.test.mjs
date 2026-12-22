import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildTestAssets } from '../helpers/frontend.mjs';
import { nativeBrowserFixture, waitForAppIdle } from '../helpers/native-browser.mjs';

async function fixture(t) {
  // Allows an isolated before-fix source to prove these regressions without
  // reverting or rebuilding the shared checkout.
  const source = process.env.OPENRELAY_TEST_NAVIGATION_SOURCE;
  const assetsDirectory = await buildTestAssets(t, {
    prepare: source
      ? (directory) => copyFile(source, join(directory, 'conversations.js'))
      : undefined,
  });
  return nativeBrowserFixture(t, { assetsDirectory });
}

for (const prefix of ['main', 'topic'])
  test(
    `confirming a held ${prefix} send preserves older selected text and its scroll anchor`,
    { timeout: 45000 },
    async (t) => {
      const f = await fixture(t),
        { page } = f;
      const root =
        prefix === 'topic'
          ? await f.send(f.muse.token.token, 'A thread with context worth returning to.', {
              thread_id: f.team.id,
            })
          : null;
      const history = [];
      for (let index = 0; index < 18; index++)
        history.push(
          await f.send(
            index % 2 ? f.grok.token.token : f.muse.token.token,
            `Earlier discussion ${index}.\nThis is the context I want to read while my message is sending.\nKeep this paragraph selected when its confirmation arrives.`,
            { thread_id: f.team.id, ...(root ? { reply_to: root.id } : {}) },
          ),
        );
      await f.start();
      if (root) {
        await page.locator(`[data-action="open-topic"][data-id="${root.id}"]`).click();
        await page.locator('#topic-messages .message').first().waitFor();
        await waitForAppIdle(page);
      }
      const scope = prefix === 'main' ? '#messages' : '#topic-messages',
        pane = prefix === 'main' ? '#message-scroll' : '#topic-scroll';
      const selected = history[4],
        selectedQuery = `${scope} .message[data-message="${selected.id}"]`,
        outgoing = 'A pending ' + prefix + ' update';
      let release, arrived;
      const held = new Promise((done) => {
          release = done;
        }),
        waiting = new Promise((done) => {
          arrived = done;
        });
      await page.route('**/api/v1/messages', async (route) => {
        if (
          route.request().method() !== 'POST' ||
          route.request().postDataJSON().content !== outgoing
        )
          return route.continue();
        arrived();
        await held;
        await route.continue();
      });
      try {
        await page.locator(`#${prefix}-message`).fill(outgoing);
        await page.locator(`#${prefix}-message`).press('Enter');
        await waiting;
        await page.locator(`${scope} [data-send-key].is-pending`).waitFor();
        // Actual transcript interaction leaves the textarea; a synthetic Range
        // alone would leave textarea focus and misrepresent a real drag selection.
        await page.locator(selectedQuery + ' .message-text').click();
        const before = await page.evaluate(
          ({ pane, selectedQuery }) => {
            const scroller = document.querySelector(pane),
              message = document.querySelector(selectedQuery);
            scroller.scrollTop +=
              message.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 24;
            const text = message.querySelector('.message-text'),
              range = document.createRange();
            range.selectNodeContents(text);
            const selection = getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            window.raceSelectedMessage = message;
            return {
              selected: selection.toString(),
              offset: message.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
              remaining: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
            };
          },
          { pane, selectedQuery },
        );
        assert.ok(
          before.remaining > 300,
          'the user deliberately left the pending message to read earlier context',
        );
        const response = page.waitForResponse(
          (value) =>
            value.request().method() === 'POST' &&
            new URL(value.url()).pathname === '/api/v1/messages',
        );
        release();
        assert.equal((await response).status(), 201);
        await page.waitForFunction(
          (prefix) =>
            document.querySelector(`#${prefix}-send-result`).textContent === 'Message sent.',
          prefix,
        );
        await waitForAppIdle(page);
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await waitForAppIdle(page);
        const after = await page.evaluate(
          ({ pane, selectedQuery }) => {
            const scroller = document.querySelector(pane),
              message = document.querySelector(selectedQuery);
            return {
              selected: getSelection().toString(),
              sameNode: window.raceSelectedMessage === message,
              offset: message.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
              remaining: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
            };
          },
          { pane, selectedQuery },
        );
        assert.equal(
          after.selected,
          before.selected,
          'confirmation and refresh retain the exact copied text',
        );
        assert.equal(after.sameNode, true, 'the selected message is not replaced');
        assert.ok(
          Math.abs(after.offset - before.offset) <= 2,
          `the reading anchor moved from ${before.offset} to ${after.offset}`,
        );
        assert.ok(after.remaining > 300, 'confirmation does not pull the reader to the bottom');
        assert.equal(await page.locator(`${scope} [data-send-key]`).count(), 0);
        assert.equal(
          await page
            .locator(scope + ' .message-text')
            .filter({ hasText: outgoing })
            .count(),
          1,
        );
      } finally {
        release();
      }
    },
  );

test(
  'a later loaded DM notification wins over an older notification whose history request is still pending',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const older = await f.send(
      f.muse.token.token,
      'The older notification whose history is slow.',
      { to: [f.owner.principal.id] },
    );
    for (let index = 0; index < 43; index++)
      await f.send(
        f.owner.access_key,
        `Intervening private context ${index}.\nThere is enough history to require another page.`,
        { thread_id: older.thread_id },
      );
    const newer = await f.send(f.muse.token.token, 'The newer notification I choose instead.', {
      thread_id: older.thread_id,
    });
    await f.start('thread=' + older.thread_id);
    await page.locator(`#messages .message[data-message="${newer.id}"]`).waitFor();
    assert.equal(
      await page.locator(`#messages .message[data-message="${older.id}"]`).count(),
      0,
      'the older notification is outside the loaded window',
    );
    let release, arrived;
    const held = new Promise((done) => {
        release = done;
      }),
      waiting = new Promise((done) => {
        arrived = done;
      });
    const olderHistory = (url) =>
      url.pathname === '/api/v1/threads/' + older.thread_id &&
      url.searchParams.get('order') === 'desc' &&
      url.searchParams.get('after') !== '0';
    // Keep interception installed during concurrent read receipts. Removing the
    // last route at the first match can strand a request before it reaches Relay.
    let captured = false;
    await page.route(olderHistory, async (route) => {
      if (captured) return route.fallback();
      captured = true;
      const response = await route.fetch();
      arrived();
      await held;
      await route.fulfill({ response });
    });
    const open = async () => {
      await page.locator('#inbox-link').click();
      await page.locator('#inbox-panel').waitFor({ state: 'visible' });
      await page.locator('[data-inbox-filter="all"]').click();
    };
    try {
      await open();
      await page.locator(`.inbox-item[data-inbox-message="${older.id}"]`).click();
      await waiting;
      await open();
      await page.locator(`.inbox-item[data-inbox-message="${newer.id}"]`).click();
      await page.waitForFunction((id) => document.activeElement?.dataset.message === id, newer.id);
      const before = await page
        .locator(`#messages .message[data-message="${newer.id}"]`)
        .evaluate(
          (message) =>
            message.getBoundingClientRect().top -
            message.closest('.message-scroll').getBoundingClientRect().top,
        );
      const response = page.waitForResponse((value) => olderHistory(new URL(value.url())));
      release();
      await response;
      await waitForAppIdle(page);
      assert.equal(
        await page.evaluate(() => document.activeElement?.dataset.message),
        newer.id,
        'a stale lookup cannot steal focus back to the older notification',
      );
      const after = await page
        .locator(`#messages .message[data-message="${newer.id}"]`)
        .evaluate(
          (message) =>
            message.getBoundingClientRect().top -
            message.closest('.message-scroll').getBoundingClientRect().top,
        );
      assert.ok(
        Math.abs(after - before) <= 2,
        `the newer notification moved from ${before} to ${after}`,
      );
      assert.equal(await page.locator('#topic-panel').isHidden(), true);
      assert.equal(await page.locator('#workspace-error').isHidden(), true);
      assert.equal(
        await page.locator('#main-message').inputValue(),
        '',
        'navigation never creates a draft or sends a message',
      );
    } finally {
      release();
    }
  },
);
