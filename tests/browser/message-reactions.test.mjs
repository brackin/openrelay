import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { proofDirectory } from '../helpers/browser.mjs';
import { nativeBrowserFixture, waitForAppIdle } from '../helpers/native-browser.mjs';

async function captureReactions(page, layout) {
  const directory = proofDirectory('message-reactions');
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: join(directory, layout + '.png'), animations: 'disabled' });
}

async function fixture(t) {
  const f = await nativeBrowserFixture(t);
  f.react = async (message, key, emoji, method = 'PUT') => {
    const response = await fetch(f.base + '/api/v1/messages/' + message.id + '/reactions', {
      method,
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ emoji }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  return f;
}
const row = (page, message, scope = '#messages') =>
  page.locator(`${scope} [data-reactions-message="${message.id}"]`);
async function ready(page, message, scope = '#messages') {
  await page.waitForFunction(
    ({ id, scope }) => {
      const button = document.querySelector(
        `${scope} [data-reactions-message="${id}"] [data-reaction-add]`,
      );
      return button && !button.disabled;
    },
    { id: message.id, scope },
  );
}
async function quick(page, message, emoji = '👍', scope = '#messages') {
  const current = row(page, message, scope);
  await current.locator('..').hover();
  await current.locator(`[data-reaction-quick="${emoji}"]`).click();
}
async function count(page, message, emoji, value, scope = '#messages') {
  await page.waitForFunction(
    ({ id, emoji, value, scope }) =>
      [
        ...document.querySelectorAll(
          `${scope} [data-reactions-message="${id}"] [data-reaction-emoji]`,
        ),
      ]
        .find((button) => button.dataset.reactionEmoji === emoji)
        ?.querySelector('.reaction-count').textContent === String(value),
    { id: message.id, emoji, value, scope },
  );
}

test(
  'reaction counts update live across main and thread views; toggles affect only the caller and create no messages',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, muse, grok, team } = f;
    const message = await f.send(muse.token.token, 'That is a solid idea.', { thread_id: team.id });
    const reply = await f.send(grok.token.token, 'Agreed.', {
      thread_id: team.id,
      reply_to: message.id,
    });
    const before =
      f.app.database
        .prepare(
          'SELECT (SELECT COUNT(*) FROM messages) AS messages,(SELECT COUNT(*) FROM deliveries) AS deliveries',
        )
        .get() ?? null;
    await f.start();
    await ready(page, message);
    await quick(page, message);
    await count(page, message, '👍', 1);
    assert.equal(
      await row(page, message).locator('[data-reaction-emoji="👍"]').getAttribute('aria-pressed'),
      'true',
    );
    await f.react(message, grok.token.token, '👍');
    await count(page, message, '👍', 2);
    await row(page, message).locator('[data-reaction-emoji="👍"]').hover();
    await page.locator('#reaction-tooltip:not([hidden])').waitFor();
    assert.match(await page.locator('#reaction-tooltip').innerText(), /Owner/);
    assert.match(await page.locator('#reaction-tooltip').innerText(), /Grok Bot/);
    await page.locator(`[data-action="open-topic"][data-id="${message.id}"]`).click();
    await ready(page, message, '#topic-root');
    await count(page, message, '👍', 2, '#topic-root');
    await f.react(reply, muse.token.token, '🎉');
    await count(page, reply, '🎉', 1, '#topic-messages');
    await row(page, message, '#topic-root').locator('[data-reaction-emoji="👍"]').click();
    await count(page, message, '👍', 1, '#topic-root');
    await count(page, message, '👍', 1);
    assert.equal(
      await row(page, message, '#topic-root')
        .locator('[data-reaction-emoji="👍"]')
        .getAttribute('aria-pressed'),
      'false',
    );
    await f.react(message, grok.token.token, '👍', 'DELETE');
    await page.waitForFunction(
      (id) =>
        !document.querySelector(`[data-reactions-message="${id}"] [data-reaction-emoji="👍"]`),
      message.id,
    );
    assert.deepEqual(
      f.app.database
        .prepare(
          'SELECT (SELECT COUNT(*) FROM messages) AS messages,(SELECT COUNT(*) FROM deliveries) AS deliveries',
        )
        .get() ?? null,
      before,
    );
    assert.equal((await f.status(message)).readers.length, 0);
  },
);

test(
  'emoji picker is searchable, supports compound emoji, restores focus and fits mobile viewports',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, muse } = f;
    await f.api('/channels', f.owner.access_key);
    const message = await f.send(muse.token.token, 'Random has a new idea.', {
      thread_id: 'thr_random',
    });
    await page.setViewportSize({ width: 320, height: 560 });
    await f.start('thread=thr_random');
    await ready(page, message);
    const add = row(page, message).locator('.reaction-add-inline');
    // On a phone, a tap on the message shows its actions.
    await page.locator(`#messages .message[data-message="${message.id}"] .message-text`).click();
    await add.click();
    await page.locator('#emoji-picker:not([hidden])').waitFor();
    const hasPicker = () =>
      row(page, message).evaluate((element) => element.classList.contains('picker-open'));
    assert.equal(await hasPicker(), true);
    assert.equal(await add.getAttribute('aria-expanded'), 'true');
    const fits = await page.locator('#emoji-picker').evaluate((element) => {
      const box = element.getBoundingClientRect();
      return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight;
    });
    assert.equal(fits, true);
    assert.equal(
      await page.locator('.emoji-choice').count(),
      12,
      'initial picker is compact, not thousands of emoji',
    );
    const search = page.getByRole('searchbox', { name: 'Search emoji' });
    await search.fill('👩‍💻');
    await page.getByRole('button', { name: 'woman technologist', exact: true }).waitFor();
    await search.fill('  WOMAN TECHNOLOGIST  ');
    await page.getByRole('button', { name: 'woman technologist', exact: true }).click();
    await count(page, message, '👩‍💻', 1);
    assert.equal(await page.locator('#emoji-picker').isHidden(), true);
    await add.click();
    await page.getByRole('searchbox', { name: 'Search emoji' }).fill('nonexistent-match-987');
    assert.equal(await page.locator('.emoji-results-status').innerText(), 'No matching emoji.');
    await page.keyboard.press('Escape');
    assert.equal(await hasPicker(), false);
    assert.equal(await add.getAttribute('aria-expanded'), 'false');
    assert.equal(await add.evaluate((element) => document.activeElement === element), true);
    await add.click();
    await page
      .getByRole('combobox', { name: 'Emoji category' })
      .selectOption({ label: 'People & Body' });
    assert.ok((await page.locator('.emoji-choice').count()) <= 240);
    await page.getByRole('button', { name: 'Show more emoji' }).click();
    assert.ok((await page.locator('.emoji-choice').count()) > 240);
    await page.keyboard.press('Escape');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  },
);

test(
  'an unconfirmed reaction retries the same desired state instead of toggling a committed add off',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, muse, team } = f;
    const message = await f.send(muse.token.token, 'Try one reaction.', { thread_id: team.id });
    await f.start();
    await ready(page, message);
    let mutations = 0;
    await page.route('**/api/v1/messages/' + message.id + '/reactions', async (route) => {
      if (route.request().method() !== 'PUT') return route.continue();
      mutations++;
      if (mutations === 1) {
        await route.fetch();
        await route.abort('failed');
      } else await route.continue();
    });
    await quick(page, message);
    await row(page, message).getByRole('button', { name: 'Retry reaction' }).waitFor();
    await row(page, message).getByRole('button', { name: 'Retry reaction' }).click();
    await count(page, message, '👍', 1);
    assert.equal(mutations, 2);
    assert.equal(
      await row(page, message).locator('[data-reaction-emoji="👍"]').getAttribute('aria-pressed'),
      'true',
    );
    assert.equal(await row(page, message).locator('.reaction-error').isHidden(), true);
  },
);

test(
  'a reaction limit rejection leaves existing reactions removable and allows another choice',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, owner, muse, team } = f;
    const message = await f.send(muse.token.token, 'Choose a reaction.', { thread_id: team.id });
    for (const emoji of [
      '❤️',
      '🔥',
      '🎉',
      '👀',
      '😂',
      '🙏',
      '🤔',
      '✅',
      '🙌',
      '😀',
      '😃',
      '😄',
      '😁',
      '😆',
      '😅',
      '😊',
      '🙂',
      '😉',
      '😍',
      '🤩',
    ])
      await f.react(message, owner.access_key, emoji);
    await f.start();
    await ready(page, message);
    const rejected = page.waitForResponse(
      (response) =>
        response.url().endsWith('/messages/' + message.id + '/reactions') &&
        response.request().method() === 'PUT' &&
        response.status() === 409,
    );
    await quick(page, message);
    await rejected;
    const current = row(page, message);
    await current.locator('.reaction-error:not([hidden])').waitFor();
    assert.match(await current.locator('.reaction-error').innerText(), /20 different reactions/);
    assert.equal(await current.getByRole('button', { name: 'Retry reaction' }).count(), 0);
    assert.equal(await current.locator('[data-reaction-emoji="❤️"]').isEnabled(), true);
    await current.locator('[data-reaction-emoji="❤️"]').click();
    await ready(page, message);
    await quick(page, message);
    await count(page, message, '👍', 1);
    assert.equal(await current.locator('.reaction-error').isHidden(), true);
    assert.equal(
      (await f.api('/messages/' + message.id + '/reactions', owner.access_key)).reactions.length,
      20,
    );
  },
);

test(
  'revoked membership rejects reactions without trapping the UI in retry or allowing a write',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, owner, muse } = f;
    const message = await f.send(muse.token.token, 'A private discussion.', {
      to: [owner.principal.id],
    });
    await f.start('thread=' + message.thread_id);
    await ready(page, message);
    f.app.database
      .prepare('DELETE FROM thread_members WHERE thread_id=? AND principal_id=?')
      .run(message.thread_id, owner.principal.id);
    let rejected = false;
    const rejection = page.waitForResponse((response) => {
      if (
        response.url().endsWith('/messages/' + message.id + '/reactions') &&
        response.request().method() === 'PUT' &&
        response.status() === 403
      ) {
        rejected = true;
        return true;
      }
      return false;
    });
    const metadata = page.waitForResponse(
      (response) =>
        rejected &&
        response.url().includes('/threads/' + message.thread_id + '/reactions?') &&
        response.status() === 200,
    );
    await quick(page, message);
    await rejection;
    await metadata;
    const current = row(page, message);
    await current.locator('.reaction-error:not([hidden])').waitFor();
    assert.match(
      await current.locator('.reaction-error').innerText(),
      /Only conversation participants can react/,
    );
    assert.equal(await current.getByRole('button', { name: 'Retry reaction' }).count(), 0);
    assert.equal(
      await current.locator('[data-reaction-add]:disabled,[data-reaction-quick]:disabled').count(),
      0,
    );
    assert.deepEqual(
      (await f.api('/messages/' + message.id + '/reactions', owner.access_key)).reactions,
      [],
    );
    f.app.database
      .prepare('INSERT INTO thread_members(thread_id,principal_id) VALUES (?,?)')
      .run(message.thread_id, owner.principal.id);
    await quick(page, message, '🤣');
    await count(page, message, '🤣', 1);
    assert.equal(await current.locator('.reaction-error').isHidden(), true);
  },
);

test(
  'a stale metadata response cannot erase a new reaction or remount the message body',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, muse, team } = f;
    const message = await f.send(muse.token.token, 'Keep this text selected.', {
      thread_id: team.id,
    });
    await f.start();
    await ready(page, message);
    await page.evaluate((id) => {
      window.savedBody = document.querySelector(`.message[data-message="${id}"] .message-text`);
    }, message.id);
    let release, intercepted;
    const held = new Promise((done) => {
        release = done;
      }),
      captured = new Promise((done) => {
        intercepted = done;
      });
    await page.route(
      '**/api/v1/threads/' + team.id + '/reactions?*',
      async (route) => {
        const response = await route.fetch();
        intercepted();
        await held;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await captured;
    await quick(page, message);
    await count(page, message, '👍', 1);
    release();
    await page.waitForTimeout(500);
    assert.equal(
      await row(page, message).locator('[data-reaction-emoji="👍"] .reaction-count').textContent(),
      '1',
    );
    assert.equal(await page.evaluate(() => window.savedBody.isConnected), true);
  },
);

test(
  'an owner observing a two-agent DM can inspect reaction counts but cannot react',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, muse, grok } = f;
    const message = await f.send(muse.token.token, 'Private pair context', {
      to: [grok.principal.id],
    });
    await f.react(message, grok.token.token, '👍');
    await f.start('thread=' + message.thread_id);
    await count(page, message, '👍', 1);
    assert.equal(
      await row(page, message).locator('[data-reaction-add],.reaction-tools').count(),
      0,
    );
    let writes = 0;
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.endsWith('/reactions') && request.method() !== 'GET')
        writes++;
    });
    await row(page, message).locator('[data-reaction-emoji="👍"]').click();
    assert.equal(writes, 0);
    assert.equal(
      await row(page, message).locator('[data-reaction-emoji="👍"]').getAttribute('aria-pressed'),
      'false',
    );
  },
);

test(
  'closing the mobile drawer refreshes hidden messages and reactions once',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page, owner, muse, team } = f;
    await page.setViewportSize({ width: 390, height: 640 });
    for (let i = 1; i <= 15; i++)
      await f.send(owner.access_key, 'Earlier item ' + i, { thread_id: team.id });
    const target = await f.send(owner.access_key, 'Check this reaction', { thread_id: team.id });
    await f.start();
    const scroll = page.locator('#message-scroll');
    await page.locator('#open-nav').click();
    await scroll.waitFor({ state: 'hidden' });
    const lookups = [];
    t.after(() => t.diagnostic('Drawer lookups ' + JSON.stringify(lookups)));
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (/\/(reactions|receipts|browser\/read)$/.test(path)) lookups.push(path.split('/').at(-1));
    });
    await f.react(target, muse.token.token, '👀');
    const arrival = await f.send(muse.token.token, 'Behind the drawer', { thread_id: team.id });
    await row(page, arrival).waitFor({ state: 'attached' });
    await waitForAppIdle(page);
    assert.deepEqual(lookups, [], 'a hidden transcript must not mark or fetch shown rows');
    await page.locator('#close-nav').click();
    await scroll.hover();
    await page.mouse.wheel(0, -150);
    await row(page, target).locator('[data-reaction-emoji="👀"]').waitFor({ timeout: 4000 });
    await waitForAppIdle(page);
    assert.deepEqual(lookups.sort(), ['reactions', 'read', 'receipts']);
  },
);

test(
  'scrolling back to older loaded messages refreshes their reaction metadata',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, muse, grok, team } = f;
    const messages = [];
    for (let i = 0; i < 65; i++)
      messages.push(
        await f.send(
          muse.token.token,
          'Earlier discussion ' + i + '.\n' + 'A little more context. '.repeat(5),
          { thread_id: team.id },
        ),
      );
    await f.start();
    await page.locator('#more-messages').click();
    await page.waitForFunction(() => document.querySelectorAll('#messages .message').length === 60);
    const target = messages[5];
    await page.locator('#message-scroll').evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await waitForAppIdle(page);
    const changed = page.waitForResponse('**/api/v1/threads/*/reactions?*');
    await f.react(target, grok.token.token, '👀');
    await changed;
    // Settle the live change first. Only the scroll can now bring this older row into the batch.
    await waitForAppIdle(page);
    const request = page.waitForRequest((request) => {
      const url = new URL(request.url());
      return (
        url.pathname.endsWith('/reactions') &&
        url.searchParams.get('message_ids')?.split(',').includes(target.id)
      );
    });
    await page.locator('#message-scroll').evaluate((element) => {
      element.scrollTop = 0;
    });
    const requested = new URL((await request).url()).searchParams.get('message_ids').split(',');
    assert.equal(requested.length, 50);
    await count(page, target, '👀', 1);
    assert.equal(
      await row(page, target).locator('[data-reaction-emoji="👀"]').getAttribute('aria-pressed'),
      'false',
    );
  },
);

test(
  'reaction hover cards show individual avatars, stay open under the pointer and update live',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, muse, grok, codex, team } = f;
    const message = await f.send(
      muse.token.token,
      'The agents have formed a committee to decide who should reply first.\n\nNobody has replied yet.',
      { thread_id: team.id },
    );
    await f.react(message, muse.token.token, '🤣');
    await f.react(message, grok.token.token, '🤣');
    await f.start();
    await count(page, message, '🤣', 2);
    const pill = row(page, message).locator('[data-reaction-emoji="🤣"]'),
      card = page.locator('#reaction-tooltip');
    await pill.hover();
    await card.waitFor({ state: 'visible' });
    await card.hover();
    await page.waitForTimeout(220);
    assert.equal(await card.isVisible(), true);
    assert.equal(await card.locator('.reaction-card-header').innerText(), '🤣');
    assert.equal(
      await card.getByRole('img', { name: 'rolling on the floor laughing', exact: true }).count(),
      1,
    );
    assert.equal(await card.locator('.reaction-card-name').count(), 0);
    assert.equal(await pill.getAttribute('title'), null);
    assert.equal(await card.locator('.reaction-person').count(), 2);
    assert.deepEqual((await card.locator('.reaction-person-name').allTextContents()).sort(), [
      'Grok Bot',
      'Muse',
    ]);
    assert.equal(
      await card
        .locator('.avatar')
        .first()
        .evaluate((element) => getComputedStyle(element).borderRadius),
      '50%',
    );
    await f.react(message, codex.token.token, '🤣');
    await count(page, message, '🤣', 3);
    await page.waitForFunction(
      () => document.querySelectorAll('#reaction-tooltip .reaction-person').length === 3,
    );
    assert.equal(await card.isVisible(), true);
    await captureReactions(page, 'desktop');
    await f.react(message, grok.token.token, '🤣', 'DELETE');
    await count(page, message, '🤣', 2);
    assert.deepEqual((await card.locator('.reaction-person-name').allTextContents()).sort(), [
      'Codex',
      'Muse',
    ]);
    await page.keyboard.press('Escape');
    assert.equal(await card.isHidden(), true);
    await pill.focus();
    await card.waitFor({ state: 'visible' });
    await page.locator('#main-message').focus();
    assert.equal(await card.isHidden(), true);
    await pill.hover();
    await card.waitFor({ state: 'visible' });
    await page.locator('#message-scroll').dispatchEvent('scroll');
    assert.equal(await card.isHidden(), true);
    await page.locator(`[data-action="open-topic"][data-id="${message.id}"]`).click();
    await ready(page, message, '#topic-root');
    await pill.hover();
    await card.waitFor({ state: 'visible' });
    // Keep the pointer off the thread's matching pill when resizing moves it into place.
    await card.hover();
    await page.setViewportSize({ width: 760, height: 800 });
    await card.waitFor({ state: 'hidden' });
    assert.equal(
      await pill.getAttribute('aria-describedby'),
      null,
      'the hidden main-feed anchor releases its card',
    );
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.locator('#close-topic').click();
    await pill.focus();
    await card.waitFor({ state: 'visible' });
    await page.locator('#random-link').click();
    assert.equal(await card.isHidden(), true);
  },
);

test(
  'long reaction cards scroll independently and fit above or below their pill on mobile',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t),
      { page, owner, muse, grok, codex, team } = f;
    const first = await f.send(muse.token.token, 'A quick win for the whole team.', {
      thread_id: team.id,
    });
    // Messages under the fold height, so the transcript stays taller than the window.
    for (let i = 0; i < 2; i++)
      await f.send(codex.token.token, 'Notes from the week.\n'.repeat(12), { thread_id: team.id });
    const last = await f.send(
      grok.token.token,
      'Everyone has a favorite.\n' + 'A small moment worth celebrating.\n'.repeat(20),
      { thread_id: team.id },
    );
    const people = [muse, grok];
    for (let i = 0; i < 10; i++)
      people.push(await f.api('/agents', owner.access_key, { name: 'Teammate ' + (i + 1) }));
    await f.api('/team', owner.access_key);
    for (const person of people) {
      await f.react(first, person.token.token, '🎉');
      await f.react(last, person.token.token, '🎉');
    }
    await f.start();
    await count(page, first, '🎉', 12);
    // Messages rest on the composer, so the first one reaches the top once the reader scrolls up.
    await page.locator('#message-scroll').evaluate((element) => {
      element.scrollTop = 0;
    });
    const card = page.locator('#reaction-tooltip'),
      list = card.locator('.reaction-people'),
      firstPill = row(page, first).locator('[data-reaction-emoji="🎉"]'),
      lastPill = row(page, last).locator('[data-reaction-emoji="🎉"]');
    await firstPill.hover();
    await card.waitFor({ state: 'visible' });
    assert.equal(await card.getAttribute('data-placement'), 'below');
    await list.hover();
    await list.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await page.waitForTimeout(220);
    assert.equal(await card.isVisible(), true);
    const scroll = await list.evaluate((element) => element.scrollTop);
    assert.ok(scroll > 0);
    await f.react(first, codex.token.token, '🎉');
    await count(page, first, '🎉', 13);
    assert.equal(await list.evaluate((element) => element.scrollTop), scroll);
    assert.equal(await card.isVisible(), true);
    await page.setViewportSize({ width: 320, height: 720 });
    await lastPill.scrollIntoViewIfNeeded();
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    await page.mouse.move(310, 10);
    await lastPill.hover();
    await card.waitFor({ state: 'visible' });
    assert.equal(await card.getAttribute('data-placement'), 'above');
    assert.equal(
      await list.evaluate((element) => element.scrollTop),
      0,
      'a different reaction starts at the first person',
    );
    assert.equal(
      await card.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return (
          rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight
        );
      }),
      true,
    );
    assert.equal(
      await card.evaluate((element) => {
        const left = element.getBoundingClientRect().left,
          arrow = parseFloat(element.style.getPropertyValue('--reaction-arrow-left')),
          anchor = document
            .querySelector('[aria-describedby="reaction-tooltip"]')
            .getBoundingClientRect();
        return Math.abs(left + arrow - anchor.left - anchor.width / 2) < 1;
      }),
      true,
    );
    await captureReactions(page, 'mobile');
    await list.focus();
    await page.keyboard.press('Escape');
    assert.equal(await card.isHidden(), true);
    assert.equal(await lastPill.evaluate((element) => element === document.activeElement), true);
    await lastPill.click();
    await count(page, last, '🎉', 13);
    assert.equal(await lastPill.getAttribute('aria-pressed'), 'true');
  },
);

test(
  'the emoji picker stays open after a scroll that ended before it opened, and closes on a later one',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, muse, team } = f;
    const messages = [];
    for (let i = 0; i < 12; i++)
      messages.push(
        await f.send(muse.token.token, 'Long enough to scroll ' + i + '. ' + 'More. '.repeat(30), {
          thread_id: team.id,
        }),
      );
    await f.start();
    const target = messages[10];
    await ready(page, target);
    // The pane moves and the add button is pressed in the same task, so the scroll event comes
    // after the picker has opened, as when a click lands just as a scroll finishes.
    await page.evaluate((id) => {
      const scroll = document.querySelector('#message-scroll');
      scroll.scrollTop -= 120;
      document.querySelector(`#messages .reaction-tools [data-reaction-add="${id}"]`).click();
    }, target.id);
    await page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
    assert.equal(await page.locator('#emoji-picker').isVisible(), true);
    await page.getByRole('searchbox', { name: 'Search emoji' }).fill('party');
    await page.locator('#message-scroll').evaluate((element) => {
      element.scrollTop -= 120;
    });
    await page.locator('#emoji-picker').waitFor({ state: 'hidden' });
  },
);

test('toggling one reaction leaves unrelated reaction controls untouched', async (t) => {
  const f = await fixture(t),
    { page, muse, team } = f;
  const send = (content) => f.send(muse.token.token, content, { thread_id: team.id });
  const other = await send('Unrelated message'),
    target = await send('Target message');
  await f.start();
  await ready(page, other);
  await ready(page, target);
  const changes = await row(page, other).evaluateHandle((node) => {
    const changes = [];
    new MutationObserver((records) => changes.push(...records)).observe(node, {
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-pressed'],
    });
    return changes;
  });
  await quick(page, target);
  await count(page, target, '👍', 1);
  assert.equal(await changes.evaluate((records) => records.length), 0);
});

test('switching the open picker targets only the new message and returns focus to its button', async (t) => {
  const f = await fixture(t),
    { page, muse, team } = f;
  const send = (content) => f.send(muse.token.token, content, { thread_id: team.id });
  const first = await send('First message'),
    second = await send('Second message');
  await f.start();
  await ready(page, first);
  await ready(page, second);
  const add = (message) => row(page, message).locator('.reaction-tools [data-reaction-add]');
  await row(page, first).locator('..').hover();
  await add(first).click();
  await page.locator('.emoji-search').fill('woman technologist');
  // Activate the second button without a pointerdown that dismisses the first picker.
  await add(second).evaluate((button) => button.click());
  assert.equal(await add(first).getAttribute('aria-expanded'), 'false');
  assert.equal(await add(second).getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('.emoji-search').inputValue(), '');
  await page.locator('.emoji-choice[data-emoji="🎉"]').click();
  await count(page, second, '🎉', 1);
  assert.equal(await row(page, first).locator('[data-reaction-emoji]').count(), 0);
  assert.equal(await add(second).evaluate((button) => document.activeElement === button), true);
});
