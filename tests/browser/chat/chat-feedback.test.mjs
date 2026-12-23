import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';

import { join } from 'node:path';
import { nativeBrowserFixture as fixture, waitForAppIdle } from '../../helpers/native-browser.mjs';
import { proofDirectory } from '../../helpers/browser.mjs';

const messageRow = (page, message, scope = '#messages') =>
  page.locator(`${scope} .message[data-message="${message.id}"]`);
const savedCount = async (f, content) =>
  f.app.database
    .prepare('SELECT COUNT(*) AS n FROM messages WHERE content=?')
    .get(JSON.stringify(content)).n;
async function openTopic(f, root) {
  await f.page.locator(`[data-action="open-topic"][data-id="${root.id}"]`).click();
  await f.page.locator(`#topic-root .message[data-message="${root.id}"]`).waitFor();
  await f.page.waitForFunction(() => !document.querySelector('#topic-message').readOnly);
}

test(
  'Team, direct messages and reply threads group consecutive authors but retain every timestamp',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const root = await f.send(f.codex.token.token, 'A discussion with compact replies', {
      thread_id: f.team.id,
    });
    const groups = [];
    for (const scope of ['team', 'direct', 'topic']) {
      const destination =
        scope === 'direct'
          ? { to: [f.owner.principal.id] }
          : { thread_id: f.team.id, ...(scope === 'topic' ? { reply_to: root.id } : {}) };
      const records = [];
      for (let index = 0; index < 4; index++) {
        const key = index < 2 || scope === 'direct' ? f.muse.token.token : f.grok.token.token;
        const message = await f.send(key, `${scope} line ${index}`, destination);
        f.app.database
          .prepare('UPDATE messages SET created_at=? WHERE id=?')
          .run(`2026-11-19T18:${['00', '01', '02', '10'][index]}:00.000Z`, message.id);
        records.push(message);
      }
      groups.push({ scope, records });
    }
    await f.start();
    for (const { scope, records } of groups) {
      if (scope === 'direct') {
        await page.locator(`[data-action="thread"][data-id="${records[0].thread_id}"]`).click();
        await messageRow(page, records[0]).waitFor();
      }
      if (scope === 'topic') {
        await page.locator('#team-link').click();
        await messageRow(page, root).waitFor();
        await openTopic(f, root);
      }
      const container = scope === 'topic' ? '#topic-messages' : '#messages';
      for (let index = 0; index < records.length; index++) {
        const row = messageRow(page, records[index], container);
        await row.waitFor();
        const grouped = index === 1 || (scope === 'direct' && index === 2);
        assert.equal(
          await row.evaluate((element) => element.classList.contains('is-continuation')),
          grouped,
          `${scope} message ${index}`,
        );
        const time = row.locator('.message-meta time');
        assert.equal(await time.isVisible(), true);
        assert.match(await time.innerText(), /\d/);
        const appearance = await row.evaluate((element) => ({
          avatar: getComputedStyle(element.querySelector('.person-avatar')).visibility,
          time: element.querySelector('time').getBoundingClientRect().height,
        }));
        assert.equal(appearance.avatar, grouped ? 'hidden' : 'visible');
        assert.ok(appearance.time > 8);
      }
    }
  },
);

test(
  'pending channel and thread messages are local previews until the held request actually commits',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const root = await f.send(f.muse.token.token, 'Reply here too', { thread_id: f.team.id });
    await f.start();
    const metadata = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (/\/(?:receipts|reactions|browser\/unread)$/.test(url.pathname)) metadata.push(url);
    });
    for (const prefix of ['main', 'topic']) {
      if (prefix === 'topic') {
        await openTopic(f, root);
        await waitForAppIdle(page);
      }
      metadata.length = 0;
      const held = Promise.withResolvers(),
        requested = Promise.withResolvers();
      await page.route(
        '**/api/v1/messages',
        async (route) => {
          requested.resolve();
          await held.promise;
          await route.continue();
        },
        { times: 1 },
      );
      const content = `A provisional ${prefix} message`,
        scope = prefix === 'main' ? '#messages' : '#topic-messages';
      try {
        await page.locator(`#${prefix}-message`).fill(content);
        await page.locator(`#${prefix}-message`).press('Enter');
        await requested.promise;
        const pending = page.locator(`${scope} .message.is-pending`);
        await pending.waitFor();
        const shownAt = Date.now();
        assert.equal(await pending.locator('.message-text').innerText(), content);
        // The preview shows at once at 70%, and says "Sending…" only once the send is slow.
        assert.equal(await pending.evaluate((row) => getComputedStyle(row).opacity), '0.7');
        assert.doesNotMatch(await pending.innerText(), /Sending/);
        assert.equal(await pending.locator('.message-send-status').isHidden(), true);
        await pending.locator('.message-send-state', { hasText: 'Sending…' }).waitFor();
        assert.ok(Date.now() - shownAt >= 650, 'Sending… waits about 800ms');
        assert.equal(await pending.locator('.message-send-status').isHidden(), true);
        assert.equal(await pending.getAttribute('data-message'), null);
        assert.equal(await pending.locator('[data-receipt-message]').count(), 0);
        assert.equal(await savedCount(f, content), 0, 'a visual preview creates no server message');
        assert.deepEqual(metadata, [], 'a pending row at the end needs no metadata refresh');
        const response = page.waitForResponse(
          (result) =>
            new URL(result.url()).pathname === '/api/v1/messages' &&
            result.request().method() === 'POST',
        );
        held.resolve();
        const confirmed = (await (await response).json()).message;
        await messageRow(page, confirmed, scope).waitFor();
        await pending.waitFor({ state: 'hidden' });
        await page.waitForFunction(
          (prefix) => document.querySelector(`#${prefix}-message`).value === '',
          prefix,
        );
        assert.equal(await savedCount(f, content), 1);
        await waitForAppIdle(page);
        for (const path of ['/receipts', '/reactions', '/browser/unread'])
          assert.ok(
            metadata.some(
              (url) =>
                url.pathname.endsWith(path) &&
                url.searchParams.get('message_ids')?.split(',').includes(confirmed.id),
            ),
            'the saved message receives its ' + path,
          );
        assert.equal(
          (await f.status(confirmed)).readers.length,
          0,
          'sending does not manufacture agent read receipts',
        );
      } finally {
        held.resolve();
      }
    }
  },
);

test(
  'failed provisional sends retry the same idempotent request and become one confirmed message',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await f.start();
    const requests = [];
    await page.route('**/api/v1/messages', async (route) => {
      requests.push({
        key: route.request().headers()['idempotency-key'],
        data: route.request().postDataJSON(),
      });
      if (requests.length === 1) await route.abort('failed');
      else await route.continue();
    });
    const content = 'Retry the same local preview once';
    await page.locator('#main-message').fill(content);
    await page.locator('#main-message').press('Enter');
    const failed = page.locator('#messages .message.is-failed');
    await failed.waitFor();
    assert.match(await failed.innerText(), /Send not confirmed/);
    assert.equal(await savedCount(f, content), 0);
    const response = page.waitForResponse(
      (result) =>
        new URL(result.url()).pathname === '/api/v1/messages' &&
        result.request().method() === 'POST',
    );
    await failed.locator('.message-send-retry').click();
    const saved = (await (await response).json()).message;
    await messageRow(page, saved).waitFor();
    await failed.waitFor({ state: 'hidden' });
    assert.deepEqual(requests[1], requests[0]);
    assert.ok(requests[0].key);
    assert.equal(await savedCount(f, content), 1);
    assert.equal(
      await page.locator('#messages .message-text').filter({ hasText: content }).count(),
      1,
    );
  },
);

test(
  'a live server confirmation replaces the preview before a delayed POST response without duplicates',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await f.start();
    assert.ok(f.app.browsers.clients.size > 0, 'the browser has a native live subscription');
    const held = Promise.withResolvers(),
      committed = Promise.withResolvers();
    await page.route(
      '**/api/v1/messages',
      async (route) => {
        const response = await route.fetch(),
          data = await response.json();
        committed.resolve(data.message);
        await held.promise;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    const content = 'Server confirmed before the send response';
    try {
      await page.locator('#main-message').fill(content);
      await page.locator('#main-message').press('Enter');
      const saved = await committed.promise;
      await messageRow(page, saved).waitFor({ timeout: 7000 });
      assert.equal(
        await page.locator('#main-send').innerText(),
        'Sending…',
        'the HTTP response is still held',
      );
      assert.equal(
        await page.locator('#messages [data-send-key]').count(),
        0,
        'matching idempotency key removes the provisional copy',
      );
      assert.equal(
        await page.locator('#messages .message-text').filter({ hasText: content }).count(),
        1,
      );
      held.resolve();
      await page.waitForFunction(() => document.querySelector('#main-message').value === '');
      assert.equal(await savedCount(f, content), 1);
      assert.equal(
        await page.locator('#messages .message-text').filter({ hasText: content }).count(),
        1,
      );
    } finally {
      held.resolve();
    }
  },
);

for (const prefix of ['main', 'topic'])
  test(
    `${prefix} arrival count preserves the reading anchor and selected text until jumping to latest`,
    { timeout: 45000 },
    async (t) => {
      const f = await fixture(t),
        { page } = f;
      await page.setViewportSize({ width: prefix === 'main' ? 320 : 390, height: 720 });
      const root = await f.send(f.muse.token.token, 'The discussion root', {
        thread_id: f.team.id,
      });
      const destination = {
          thread_id: f.team.id,
          ...(prefix === 'topic' ? { reply_to: root.id } : {}),
        },
        records = [];
      for (let index = 0; index < 25; index++)
        records.push(
          await f.send(
            f.grok.token.token,
            `Keep this reading context ${index}. There is enough detail in each line to make the transcript scroll.`,
            destination,
          ),
        );
      await f.start();
      if (prefix === 'topic') await openTopic(f, root);
      const scope = prefix === 'main' ? '#messages' : '#topic-messages',
        pane = prefix === 'main' ? '#message-scroll' : '#topic-scroll',
        pill = prefix === 'main' ? '#jump-latest' : '#jump-replies';
      const selected = messageRow(page, records[4], scope);
      await selected.waitFor();
      const before = await selected.evaluate((element, pane) => {
        const scroll = document.querySelector(pane);
        scroll.scrollTop +=
          element.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
        const range = document.createRange();
        range.selectNodeContents(element.querySelector('.message-text'));
        getSelection().removeAllRanges();
        getSelection().addRange(range);
        window.feedbackSelectedMessage = element;
        return {
          offset: element.getBoundingClientRect().top - scroll.getBoundingClientRect().top,
          text: getSelection().toString(),
          away: scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight,
        };
      }, pane);
      assert.ok(before.away > 150, 'the user is reading earlier messages');
      const paneBefore = await page.locator(pane).boundingBox();
      assert.ok(
        Math.abs(before.offset) < 2,
        'the selected message is actually at the top of the reading pane',
      );
      for (let index = 0; index < 3; index++) {
        const arrival = await f.send(
          f.muse.token.token,
          `An incoming update ${index}`,
          destination,
        );
        await messageRow(page, arrival, scope).waitFor();
      }
      await page.waitForFunction(
        (pill) => document.querySelector(pill).textContent === '3 new',
        pill,
      );
      assert.equal(await page.locator(pill).isVisible(), true);
      assert.equal(
        await page.locator(pill).getAttribute('aria-label'),
        '3 new messages, jump to latest',
      );
      const [paneBox, pillBox, composerBox] = await Promise.all([
        page.locator(pane).boundingBox(),
        page.locator(pill).boundingBox(),
        page.locator(`#${prefix}-composer`).boundingBox(),
      ]);
      // The jump control floats at the transcript's bottom centre without resizing it.
      assert.deepEqual(paneBox, paneBefore, 'showing the jump control never resizes the pane');
      assert.ok(
        pillBox.y > paneBox.y && pillBox.y + pillBox.height < paneBox.y + paneBox.height,
        'the jump control floats inside the transcript',
      );
      assert.ok(
        Math.abs(pillBox.x + pillBox.width / 2 - (paneBox.x + paneBox.width / 2)) < 2,
        'the jump control is centred',
      );
      assert.ok(pillBox.y + pillBox.height <= composerBox.y, 'it stays above the composer');
      const after = await selected.evaluate(
        (element, pane) => ({
          connected: window.feedbackSelectedMessage === element && element.isConnected,
          text: getSelection().toString(),
          offset:
            element.getBoundingClientRect().top -
            document.querySelector(pane).getBoundingClientRect().top,
        }),
        pane,
      );
      assert.equal(after.connected, true);
      assert.equal(after.text, before.text);
      assert.ok(
        Math.abs(after.offset - before.offset) < 2,
        `reading anchor moved by ${after.offset - before.offset}px`,
      );
      const proof = proofDirectory('design-details');
      await mkdir(proof, { recursive: true });
      await page.screenshot({ path: join(proof, `${prefix}-arrivals-mobile.png`) });
      await page.setViewportSize({ width: prefix === 'main' ? 320 : 390, height: 360 });
      await page.evaluate(
        () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
      );
      const [shortPane, shortPill, shortComposer] = await Promise.all([
        page.locator(pane).boundingBox(),
        page.locator(pill).boundingBox(),
        page.locator(`#${prefix}-composer`).boundingBox(),
      ]);
      assert.ok(shortPane.height >= 96, 'short screens retain room to read the conversation');
      assert.ok(
        shortPill.y > shortPane.y &&
          shortPill.y + shortPill.height < shortPane.y + shortPane.height &&
          shortPill.y + shortPill.height <= shortComposer.y,
        'short screens keep the jump control inside the transcript, clear of the input',
      );
      assert.ok(shortComposer.y + shortComposer.height <= 360);
      await page.screenshot({ path: join(proof, `${prefix}-arrivals-short.png`) });
      await page.locator(pill).click();
      await page.locator(pill).waitFor({ state: 'hidden' });
      // It glides to the latest message.
      await page.waitForFunction((pane) => {
        const element = document.querySelector(pane);
        return element.scrollHeight - element.scrollTop - element.clientHeight < 5;
      }, pane);
    },
  );

test(
  'a notification highlights its exact reply while reduced motion disables animated feedback',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const root = await f.send(f.muse.token.token, 'A discussion to revisit', {
      thread_id: f.team.id,
    });
    const reply = await f.send(f.grok.token.token, 'This is the exact reply to reveal', {
      thread_id: f.team.id,
      reply_to: root.id,
    });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await f.start();
    await page.locator('#inbox-link').click();
    const notification = page.locator(`.inbox-item[data-inbox-message="${reply.id}"]`);
    await notification.waitFor();
    await notification.click();
    const target = messageRow(page, reply, '#topic-messages');
    await target.waitFor();
    await page.waitForFunction(
      (id) =>
        document
          .querySelector(`#topic-messages .message[data-message="${id}"]`)
          ?.classList.contains('is-targeted'),
      reply.id,
    );
    const feedback = await target.evaluate((element) => ({
      focused: document.activeElement === element,
      transition: getComputedStyle(element).transitionDuration,
      animations: element.getAnimations().length,
      background: getComputedStyle(element).backgroundColor,
    }));
    assert.equal(feedback.focused, true);
    assert.equal(feedback.transition, '0s');
    assert.equal(feedback.animations, 0);
    assert.equal(feedback.background, 'rgb(255, 247, 223)');
    await page.waitForFunction(
      (id) =>
        !document
          .querySelector(`#topic-messages .message[data-message="${id}"]`)
          .classList.contains('is-targeted'),
      reply.id,
    );
  },
);

test(
  'mobile continuation footers and reaction targets stay compact, separate and usable',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const root = await f.send(f.grok.token.token, 'Discuss the launch here', {
      thread_id: f.team.id,
    });
    const runs = [];
    for (const isTopic of [false, true]) {
      const destination = { thread_id: f.team.id, ...(isTopic ? { reply_to: root.id } : {}) },
        items = [];
      for (const text of [
        'The first useful thought.',
        'A short follow-up.',
        'Another detail, with reactions.',
      ])
        items.push(await f.send(f.muse.token.token, text, destination));
      for (const emoji of ['👍', '🎉', '❤️']) {
        const response = await fetch(`${f.base}/api/v1/messages/${items[2].id}/reactions`, {
          method: 'PUT',
          headers: {
            Authorization: 'Bearer ' + f.owner.access_key,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ emoji }),
        });
        assert.equal(response.status, 200);
      }
      runs.push({ isTopic, items });
    }
    await page.setViewportSize({ width: 320, height: 844 });
    await f.start();
    for (const { isTopic, items } of runs) {
      if (isTopic) await openTopic(f, root);
      const scope = isTopic ? '#topic-messages' : '#messages';
      const second = messageRow(page, items[1], scope);
      await second.scrollIntoViewIfNeeded();
      const layout = await second.evaluate((el) => {
        const body = el.querySelector('.message-text').getBoundingClientRect(),
          meta = el.querySelector('.message-meta').getBoundingClientRect(),
          add = el.querySelector('.reaction-add-inline').getBoundingClientRect(),
          actions = el.querySelector('.message-reactions').getBoundingClientRect();
        return {
          row: el.getBoundingClientRect().toJSON(),
          body: body.toJSON(),
          meta: meta.toJSON(),
          add: add.toJSON(),
          actions: actions.toJSON(),
        };
      });
      assert.ok(layout.meta.y >= layout.body.bottom, 'continuation metadata follows the text');
      assert.ok(layout.meta.height < 44, 'and its footer is only as tall as its time');
      assert.equal(layout.actions.height, 0, 'actions take no space in the row');
      // Hidden, the bar waits 4px below where it shows.
      assert.ok(layout.add.bottom <= layout.row.top + 8, 'they float above it, clear of the text');
      assert.ok(
        layout.add.width >= 44 && layout.add.height >= 44,
        'add reaction has a full touch target',
      );
      // An earlier message shows its actions once tapped.
      await second.locator('.message-text').click();
      await second.locator('.reaction-add-inline').click();
      await page.locator('#emoji-picker').waitFor();
      await page.locator('.emoji-picker-close').click();
      const reacted = messageRow(page, items[2], scope);
      await reacted.scrollIntoViewIfNeeded();
      await reacted.locator('.message-text').click();
      await page.waitForFunction(
        (id) =>
          document.querySelectorAll(`[data-reactions-message="${id}"] .reaction-pill`).length === 3,
        items[2].id,
      );
      const targets = await reacted
        .locator('.reaction-pill,.reaction-add-inline')
        .evaluateAll((elements) =>
          elements.map((el) => {
            const r = el.getBoundingClientRect();
            return {
              ...r.toJSON(),
              hit: el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)),
            };
          }),
        );
      for (const target of targets) {
        assert.ok(target.width >= 44 && target.height >= 44);
        assert.equal(target.hit, true, 'each target is independently reachable');
      }
      for (let a = 0; a < targets.length; a++)
        for (let b = a + 1; b < targets.length; b++)
          assert.ok(
            targets[a].right <= targets[b].x ||
              targets[b].right <= targets[a].x ||
              targets[a].bottom <= targets[b].y ||
              targets[b].bottom <= targets[a].y,
            'reaction hit targets do not overlap',
          );
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      const directory = proofDirectory('design-details');
      await mkdir(directory, { recursive: true });
      await page.screenshot({
        path: join(directory, isTopic ? 'thread-mobile-320.png' : 'channel-mobile-320.png'),
      });
    }
  },
);

test(
  'narrow composer keeps locked recipients and visibility clear while sending and retrying',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await page.setViewportSize({ width: 320, height: 720 });
    await f.start();
    await page.locator('#main-attention-label').click();
    await page.locator(`#main-targets input[value="${f.muse.principal.id}"]`).check();
    await page.locator('#main-attention-label').click();
    const held = Promise.withResolvers(),
      requested = Promise.withResolvers();
    await page.route(
      '**/api/v1/messages',
      async (route) => {
        requested.resolve();
        await held.promise;
        await route.fulfill({
          status: 503,
          json: { error: { message: 'Temporarily unavailable' } },
        });
      },
      { times: 1 },
    );
    try {
      await page.locator('#main-message').fill('Keep this useful thought.');
      await page.locator('#main-message').press('Enter');
      await requested.promise;
      const verifyFooter = async () => {
        assert.equal(await page.locator('#main-attention').isVisible(), true);
        assert.equal(await page.locator('#main-attention-label').innerText(), 'Notify: Muse');
        assert.equal(
          await page.locator('#main-attention-label').getAttribute('aria-disabled'),
          'true',
        );
        await page.locator('#main-attention-label').click();
        assert.equal(await page.locator('#main-attention').getAttribute('open'), null);
        const [note, summary, send] = await Promise.all(
          ['#main-send-note', '#main-attention-label', '#main-send'].map((selector) =>
            page.locator(selector).boundingBox(),
          ),
        );
        assert.ok(
          note.y >= summary.y + summary.height - 1 || note.x >= summary.x + summary.width - 1,
          'visibility stays below or beside the locked recipient control without overlap',
        );
        // Keep the audience visible beside Send on phones too.
        assert.ok(
          note.x + note.width <= send.x ||
            note.y + note.height <= send.y ||
            note.y >= send.y + send.height - 1,
          'visibility stays beside, above or below Send without overlap',
        );
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      };
      await verifyFooter();
      held.resolve();
      await page.locator('#messages .is-failed').waitFor();
      await verifyFooter();
      const directory = proofDirectory('design-details');
      await mkdir(directory, { recursive: true });
      await page.screenshot({ path: join(directory, 'failed-send-mobile-320.png') });
      await page.locator('#main-send').click();
      await page.waitForFunction(() => document.querySelector('#main-message').value === '');
      assert.equal(
        await page.locator('#main-attention-label').getAttribute('aria-disabled'),
        'false',
      );
    } finally {
      held.resolve();
    }
  },
);
