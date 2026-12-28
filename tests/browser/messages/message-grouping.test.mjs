import assert from 'node:assert/strict';
import { waitForTopicEntrance } from '../../helpers/chat-browser.mjs';
import {
  browserTest,
  holdRequest,
  waitForAppIdle,
  topicButton,
} from '../../helpers/native-browser.mjs';

const rowFor = (page, message, scope = '#messages') =>
  page.locator(`${scope} .message[data-message="${message.id}"]`);
async function timestamp(f, message, second, minute = 45) {
  const value = `2026-11-20T21:${minute}:${String(second).padStart(2, '0')}.000Z`;
  f.app.database.prepare('UPDATE messages SET created_at=? WHERE id=?').run(value, message.id);
  return value;
}
async function openTopic(f, root) {
  await f.page.locator('#team-link').click();
  await topicButton(f.page, root).click();
  await f.page.locator('#topic-messages .message').first().waitFor();
  await waitForAppIdle(f.page);
}
async function opacity(page, message, expected, scope = '#messages') {
  await page.waitForFunction(
    ({ id, scope, expected }) => {
      const time = document.querySelector(
        `${scope} .message[data-message="${id}"] .message-meta time`,
      );
      return time && Number(getComputedStyle(time).opacity) === expected;
    },
    { id: message.id, scope, expected },
  );
}
async function geometry(row) {
  return row.evaluate((element) => {
    const bounds = (node) => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return { x, y, width, height };
    };
    return {
      row: bounds(element),
      text: bounds(element.querySelector('.message-text')),
      receipt: bounds(element.querySelector('[data-receipt-message]')),
      time: bounds(element.querySelector('time')),
    };
  });
}

// These journeys exercise the actual renderers and CSS, not just the grouping
// helper: compact rows still expose their exact time and independent receipts.
browserTest(
  'same-minute DM and thread messages reveal timestamps without shifting text or losing live receipts',
  { timeout: 60000 },
  async (f) => {
    const { page, owner, muse, team } = f;
    const root = await f.send(owner, 'Thread for a compact conversation');
    const groups = [];
    for (const scope of ['#messages', '#topic-messages']) {
      const records = [];
      for (let index = 0; index < 3; index++) {
        const destination =
          scope === '#messages'
            ? { to: [muse.principal.id] }
            : { thread_id: team.id, reply_to: root.id };
        const message = await f.send(
          owner,
          `A short ${scope === '#messages' ? 'direct' : 'thread'} message ${index}`,
          destination,
        );
        const created = await timestamp(f, message, index + 1, index === 2 ? 46 : 45);
        records.push({ ...message, created_at: created });
      }
      groups.push({ scope, records });
    }
    await f.start('thread=' + groups[0].records[0].thread_id);
    assert.equal(await page.evaluate(() => matchMedia('(pointer:fine)').matches), true);
    for (const { scope, records } of groups) {
      if (scope === '#topic-messages') {
        await openTopic(f, root);
        await waitForTopicEntrance(page);
      }
      const compact = rowFor(page, records[1], scope),
        later = rowFor(page, records[2], scope);
      await compact.waitFor();
      await page.mouse.move(0, 0);
      assert.equal(
        await compact.evaluate((element) => element.classList.contains('is-same-minute')),
        true,
      );
      assert.equal(
        await later.evaluate((element) => element.classList.contains('is-same-minute')),
        false,
      );
      await opacity(page, records[1], 0, scope);
      await opacity(page, records[2], 1, scope);
      assert.equal(await compact.locator('time').getAttribute('datetime'), records[1].created_at);
      assert.ok(
        await compact.locator('time').getAttribute('title'),
        'exact time has an accessible description',
      );
      const before = await geometry(compact);
      assert.ok(
        Math.abs(before.text.y - before.receipt.y) <= 7,
        'receipt belongs to the text row, without a duplicate time header',
      );
      assert.ok(
        before.time.x + before.time.width <= before.text.x,
        'hover time fits in the avatar gutter',
      );
      await compact.locator('.message-text').hover();
      await opacity(page, records[1], 1, scope);
      const hovered = await geometry(compact);
      assert.deepEqual(hovered.row, before.row, 'hover does not resize or move the message');
      assert.deepEqual(hovered.text, before.text, 'hover does not move the text');
      await page.mouse.move(0, 0);
      await opacity(page, records[1], 0, scope);
      await f.receipt(records[1], scope).focus();
      await opacity(page, records[1], 1, scope);
      assert.deepEqual(
        (await geometry(compact)).text,
        before.text,
        'keyboard focus does not move the text',
      );
      await page.keyboard.press('Escape');
      await f.api('/messages/' + records[1].id, muse.token.token);
      await page.waitForFunction(
        ({ id, scope }) =>
          document
            .querySelector(`${scope} [data-receipt-message="${id}"]`)
            ?.classList.contains('is-read'),
        { id: records[1].id, scope },
      );
      assert.equal(
        await f.receipt(records[1], scope).locator('[data-receipt-count]').innerText(),
        '1',
      );
      assert.equal(
        await f
          .receipt(records[0], scope)
          .evaluate((element) => element.classList.contains('is-read')),
        false,
        'a grouped neighbor keeps its own unread receipt',
      );
      assert.equal(
        await f
          .receipt(records[2], scope)
          .evaluate((element) => element.classList.contains('is-read')),
        false,
      );
      assert.equal(await page.locator(`${scope} [data-receipt-message]`).count(), 3);
      await (
        scope === '#messages' ? page.locator('#main-message') : page.locator('#topic-message')
      ).focus();
    }
  },
);

async function verifyUnreadRun(page, records, scope) {
  await page.waitForFunction(
    ({ ids, scope }) =>
      ids.every((id) =>
        document
          .querySelector(`${scope} .message[data-message="${id}"]`)
          ?.classList.contains('is-new'),
      ),
    { ids: records.map((record) => record.id), scope },
  );
  const rows = await page.locator(`${scope} .message.is-new`).evaluateAll((elements) =>
    elements.map((element) => {
      const host = element.closest('.topic-entry') || element;
      return {
        id: element.dataset.message,
        boundary: element.classList.contains('is-unread-boundary'),
        avatar: getComputedStyle(element.querySelector('.person-avatar')).visibility,
        time: getComputedStyle(element.querySelector('time')).opacity,
        rail: getComputedStyle(host, '::before').content,
        dot: getComputedStyle(element.querySelector('.message-meta strong'), '::after').width,
      };
    }),
  );
  assert.deepEqual(
    rows.map((row) => row.id),
    records.map((record) => record.id),
  );
  assert.deepEqual(
    rows.map((row) => row.boundary),
    [true, false, false],
  );
  assert.equal(
    rows[0].avatar,
    'visible',
    'unread boundary restores the sender even inside a same-author run',
  );
  assert.equal(rows[0].time, '1', 'unread boundary restores its time');
  assert.ok(
    rows.every((row) => row.rail === 'none'),
    'new rows have no coloured rail',
  );
  assert.deepEqual(
    rows.map((row) => row.dot),
    ['7px', 'auto', 'auto'],
  );
  return rows.map(({ id, boundary }) => ({ id, boundary }));
}

browserTest(
  'DM and thread unread runs connect through row spacing and survive receipt refresh',
  { timeout: 60000 },
  async (f) => {
    const { page, owner, muse, team } = f;
    const root = await f.send(owner, 'Thread with a new message run');
    const groups = [];
    for (const scope of ['#messages', '#topic-messages']) {
      const records = [];
      for (let index = 0; index < 4; index++) {
        const destination =
          scope === '#messages'
            ? { to: [owner.principal.id] }
            : { thread_id: team.id, reply_to: root.id };
        const message = await f.send(muse, `A grouped update ${index} in ${scope}`, destination);
        await timestamp(f, message, index + 1);
        records.push(message);
      }
      f.app.database
        .prepare('INSERT INTO browser_message_reads(message_seq,principal_id) VALUES (?,?)')
        .run(records[0].seq, owner.principal.id);
      groups.push({ scope, records });
    }
    await f.start('thread=' + groups[0].records[0].thread_id);
    for (const { scope, records } of groups) {
      if (scope === '#topic-messages') {
        // Finish the channel-only unread lookup after its thread has opened.
        const channel = await holdRequest(
          page,
          (url) =>
            url.pathname === '/api/v1/browser/unread' &&
            url.searchParams.get('message_ids') === root.id,
        );
        const opening = openTopic(f, root);
        await channel.requested;
        await rowFor(page, records[1], scope).waitFor();
        channel.release();
        await opening;
      }
      const before = await verifyUnreadRun(page, records.slice(1), scope);
      await f.refresh();
      assert.deepEqual(
        await verifyUnreadRun(page, records.slice(1), scope),
        before,
        'metadata refresh keeps arrival grouping stable',
      );
      assert.equal(
        (await f.status(records[1])).readers.length,
        0,
        'the human unread accent never creates agent receipts',
      );
      assert.equal(
        await rowFor(page, records[0], scope).evaluate((element) =>
          element.classList.contains('is-new'),
        ),
        false,
      );
    }
  },
);

browserTest(
  'a live first reply keeps focus and marks one new sender until leaving the thread',
  { timeout: 60000 },
  async (f) => {
    const { page, owner, muse } = f;
    const root = await f.send(owner, 'Waiting for feedback');
    const empty = await f.send(owner, 'A second discussion');
    await timestamp(f, root, 1);
    await timestamp(f, empty, 2);
    await f.start();
    const button = (message) =>
      page.locator(`#messages [data-action="open-topic"][data-id="${message.id}"]`);
    const position = () =>
      button(root).evaluate((node) => getComputedStyle(node.parentElement).position);
    const boundary = page.locator(
      '#topic-messages > .message.is-unread-boundary:first-child .message-meta > strong',
    );
    await button(root).focus();
    assert.equal(await position(), 'absolute');
    const reply = await f.send(muse, 'Feedback for the owner', {
      reply_to: root.id,
      mentions: [owner.principal.id],
    });
    await timestamp(f, reply, 3);
    await button(root).getByText('1 reply', { exact: true }).waitFor();
    await waitForAppIdle(page);
    assert.notEqual(await position(), 'absolute');
    assert.ok(await button(root).evaluate((node) => document.activeElement === node));
    await button(root).click();
    await rowFor(page, reply, '#topic-messages').waitFor();
    await waitForAppIdle(page);
    const dot = () => boundary.evaluate((sender) => getComputedStyle(sender, '::after').width);
    assert.equal(await dot(), '7px');
    assert.equal(await page.locator('.topic-heading #topic-reply-count').innerText(), '1 reply');
    assert.equal(await page.locator('.topic-divider').isVisible(), true);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await dot(), '7px');
    await page.locator('#close-topic').click();
    assert.notEqual(await position(), 'absolute');
    await button(empty).focus();
    assert.equal(
      await button(empty).evaluate((node) => getComputedStyle(node.parentElement).position),
      'absolute',
    );
    await button(empty).click();
    await page.getByText('No replies yet.', { exact: true }).waitFor();
    assert.equal(await boundary.count(), 0);
    assert.equal(await page.locator('.topic-divider').isVisible(), true);
  },
);

browserTest(
  'a long same-minute message wraps under its receipt at the full text width',
  { timeout: 60000 },
  async (f) => {
    const { page, owner, team } = f;
    const root = await f.send(owner, 'Thread for a long grouped reply');
    const words =
      'The receipt belongs beside the first line only, and every later line of this reply should use the whole column. ';
    const records = [];
    for (const [index, text] of ['A short opener.', words.repeat(5)].entries()) {
      const message = await f.send(owner, text, {
        reply_to: root.id,
      });
      await timestamp(f, message, index + 1);
      records.push(message);
    }
    await f.start('thread=' + team.id);
    await openTopic(f, root);
    const row = rowFor(page, records[1], '#topic-messages');
    assert.equal(
      await row.evaluate((element) => element.classList.contains('is-same-minute')),
      true,
    );
    const layout = await row.evaluate((element) => {
      const text = element.querySelector('.message-text'),
        body = element.querySelector('.message-body');
      const receipt = element.querySelector('[data-receipt-message]').getBoundingClientRect();
      const lines = [...text.getClientRects()],
        range = document.createRange();
      range.selectNodeContents(text);
      const rights = [...range.getClientRects()].map((rect) => rect.right);
      return {
        text: lines[0].width,
        expected: Math.min(
          body.getBoundingClientRect().width,
          parseFloat(getComputedStyle(text).maxWidth),
        ),
        receiptLeft: receipt.left,
        receiptTop: receipt.top,
        textTop: lines[0].top,
        widestLine: Math.max(...rights),
      };
    });
    assert.ok(
      layout.text >= layout.expected - 1,
      `text keeps the full width (${layout.text} of ${layout.expected})`,
    );
    assert.ok(
      layout.widestLine > layout.receiptLeft,
      'later lines run under the receipt instead of stopping beside it',
    );
    assert.ok(
      Math.abs(layout.textTop - layout.receiptTop) <= 7,
      'the receipt stays on the first line',
    );
  },
);
