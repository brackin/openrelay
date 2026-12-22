import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { proofDirectory } from '../helpers/browser.mjs';
import { nativeBrowserFixture as fixture, waitForAppIdle } from '../helpers/native-browser.mjs';

const panel = '#read-receipts-popover';
async function readCount(page, message, count, scope = '#messages') {
  await page.waitForFunction(
    ({ id, count, scope }) => {
      const button = document.querySelector(`${scope} button[data-receipt-message="${id}"]`);
      return (
        button?.classList.contains('is-read') &&
        button.querySelector('[data-receipt-count]').textContent === String(count)
      );
    },
    { id: message.id, count, scope },
    { timeout: 8000 },
  );
}

test(
  'a single gray check turns blue and updates its count automatically while hover details and the draft stay open',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, owner, muse, grok, team } = f;
    const root = await f.send(owner.access_key, 'Please check this context.', {
      thread_id: team.id,
    });
    const handled = await f.send(owner.access_key, 'Handled input without a read receipt.', {
      thread_id: team.id,
    });
    await f.api('/messages/' + handled.id + '/ack', muse.token.token, {});
    await f.start();
    assert.equal(await f.receipt(root).isVisible(), true);
    assert.equal(await f.receipt(root).getAttribute('aria-label'), 'No read receipt yet');
    assert.equal(
      await f.receipt(root).evaluate((button) => button.classList.contains('is-read')),
      false,
    );
    assert.equal(
      await f.receipt(root).locator('svg path').getAttribute('d'),
      'M4 10.5 8 14.5 16 5.5',
    );
    assert.equal(await f.receipt(root).locator('[data-receipt-count]').isHidden(), true);
    assert.equal(
      await f.receipt(handled).evaluate((button) => button.classList.contains('is-read')),
      false,
      'ACK is not a read',
    );
    await page.locator('#main-message').fill('Keep this unsent draft.');
    const count = await page.locator('#messages .message').count();
    await f.receipt(root).hover();
    await page.locator(panel).waitFor({ state: 'visible' });
    assert.match(await page.locator('[data-receipt-status]').innerText(), /No read receipt yet/);
    assert.equal(
      await page.locator('.receipt-list li').count(),
      0,
      'unread recipients do not appear in the card',
    );
    await f.api('/messages/' + root.id, muse.token.token);
    await readCount(page, root, 1);
    assert.equal(await f.receipt(root).getAttribute('aria-label'), 'Read by Muse');
    assert.equal(await page.locator(panel).isVisible(), true);
    assert.equal(await page.locator('.receipt-list time').count(), 1);
    assert.deepEqual(await page.locator('.receipt-list strong').allTextContents(), ['Muse']);
    assert.equal(
      await page.locator('.receipt-list time').getAttribute('datetime'),
      (await f.status(root)).readers[0].read_at,
    );
    await f.api('/messages/' + root.id, grok.token.token);
    await readCount(page, root, 2);
    await page.waitForFunction(() => document.querySelectorAll('.receipt-list time').length === 2);
    assert.equal(await page.locator('#messages .message').count(), count);
    assert.equal(await page.locator('#main-message').inputValue(), 'Keep this unsent draft.');
    assert.equal(
      (await f.status(root)).recipients.find((item) => item.recipient_id === muse.principal.id)
        .acked_at,
      null,
    );
    const card = await page.locator(panel).boundingBox();
    await page.mouse.move(card.x + card.width / 2, card.y + card.height / 2);
    await page.waitForTimeout(220);
    assert.equal(await page.locator(panel).isVisible(), true, 'pointer can move onto the details');
    await page.locator('#main-message').click();
    await page.locator(panel).waitFor({ state: 'hidden' });
    await f.receipt(root).focus();
    await page.locator(panel).waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    await page.locator(panel).waitFor({ state: 'hidden' });
    assert.equal(
      await f.receipt(root).evaluate((element) => element === document.activeElement),
      true,
    );
    await f.send(owner.access_key, 'A fresh message must not reopen dismissed details.', {
      thread_id: team.id,
    });
    await page
      .getByText('A fresh message must not reopen dismissed details.', { exact: true })
      .waitFor();
    assert.equal(
      await page.locator(panel).isHidden(),
      true,
      'restoring keyboard focus during an update respects Escape',
    );
    assert.equal(
      (await f.status(handled)).readers.length,
      0,
      'hover and owner viewing must not create agent receipts',
    );
  },
);

test(
  'context readers and paged reply receipts stay accessible by tap on a phone',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { owner, muse, grok, codex, team } = f;
    const root = await f.send(owner.access_key, 'A question for Muse and Grok.', {
      thread_id: team.id,
      mentions: [muse.principal.id, grok.principal.id],
    });
    const replies = [];
    for (let i = 0; i < 32; i++)
      replies.push(
        await f.send(owner.access_key, 'Topic follow-up ' + i, {
          thread_id: team.id,
          reply_to: root.id,
          mentions: [muse.principal.id],
        }),
      );
    await f.api('/messages/' + root.id, muse.token.token);
    await f.api('/messages/' + root.id, codex.token.token);
    await f.api('/messages/' + replies[2].id, muse.token.token);
    assert.ok(
      !(await f.status(root)).recipients.some(
        (recipient) => recipient.recipient_id === codex.principal.id,
      ),
    );
    const context = await f.browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();
    await page.goto(f.base + '/#access_key=' + owner.access_key);
    await page.locator('#workspace').waitFor();
    await page.evaluate((id) => {
      location.hash = 'topic=' + id;
    }, root.id);
    await page.locator('#topic-messages .message').first().waitFor();
    await readCount(page, root, 2, '#topic-root');
    await readCount(page, replies[2], 1, '#topic-messages');
    assert.equal(await page.locator('#topic-messages .message').count(), 30);
    assert.equal(await page.locator('#more-replies').isVisible(), true);
    const button = page.locator(`#topic-root button[data-receipt-message="${root.id}"]`);
    await button.tap();
    await page.locator(panel).waitFor({ state: 'visible' });
    assert.deepEqual(
      new Set(await page.locator('.receipt-list strong').allTextContents()),
      new Set(['Muse', 'Codex']),
    );
    assert.equal(await page.locator('.receipt-list time').count(), 2);
    assert.doesNotMatch(
      await page.locator('.receipt-list').innerText(),
      /Grok Bot|No read receipt yet/,
    );
    const dimensions = await page.evaluate(() => ({
      width: innerWidth,
      height: innerHeight,
      document: document.documentElement.scrollWidth,
      panel: document.querySelector('#read-receipts-popover').getBoundingClientRect().toJSON(),
    }));
    assert.ok(dimensions.document <= dimensions.width);
    assert.ok(dimensions.panel.left >= 0 && dimensions.panel.right <= dimensions.width);
    assert.ok(dimensions.panel.top >= 0 && dimensions.panel.bottom <= dimensions.height);
    assert.ok(
      dimensions.panel.width <= 260 && dimensions.panel.height < 120,
      'two readers fit in a compact card',
    );
    const proof = proofDirectory('read-receipts');
    await mkdir(proof, { recursive: true });
    await page.screenshot({ path: join(proof, 'read-receipts-mobile.png') });
    await button.tap();
    await page.locator(panel).waitFor({ state: 'hidden' });
    await context.close();
  },
);

test(
  'view times use the local calendar and keep full dates available',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { owner, muse, grok, codex, team } = f;
    const message = await f.send(owner.access_key, 'A quick look at view times.', {
      thread_id: team.id,
    });
    const context = await f.browser.newContext({
      viewport: { width: 1280, height: 900 },
      locale: 'en-US',
      timezoneId: 'America/Los_Angeles',
    });
    const page = await context.newPage();
    // Immediately after midnight, a recent view still belongs to yesterday.
    await page.clock.setFixedTime(new Date('2026-11-19T08:05:00Z'));
    const times = ['2026-11-19T08:01:00Z', '2026-11-19T07:59:00Z', '2026-11-17T19:25:00Z'];
    const agents = [muse, grok, codex];
    await page.route('**/api/v1/threads/*/receipts?*', (route) =>
      route.fulfill({
        json: {
          items: [
            {
              message_id: message.id,
              recipients: [],
              readers: agents.map((agent, index) => ({
                principal_id: agent.principal.id,
                name: agent.principal.name,
                read_at: times[index],
              })),
            },
          ],
        },
      }),
    );
    await page.goto(f.base + '/#access_key=' + owner.access_key);
    await page.locator('#workspace').waitFor({ state: 'visible' });
    await readCount(page, message, 3);
    await page.locator(`button[data-receipt-message="${message.id}"]`).hover();
    await page.locator(panel).waitFor({ state: 'visible' });
    const values = page.locator('.receipt-list time');
    assert.deepEqual(await values.allTextContents(), [
      '12:01 AM',
      'Yesterday, 11:59 PM',
      'Nov 17, 11:25 AM',
    ]);
    assert.deepEqual(
      await values.evaluateAll((elements) => elements.map((element) => element.dateTime)),
      times,
    );
    assert.match(
      await values.first().getAttribute('title'),
      /First viewed Thursday, November 19, 2026/,
    );
    assert.equal(await page.locator('#read-receipts-title').innerText(), 'Seen by');
    assert.equal(await page.locator('.receipt-note').count(), 0);
    const proof = proofDirectory('compact-popovers');
    await mkdir(proof, { recursive: true });
    await page.screenshot({ path: join(proof, 'read-receipts-desktop.png') });
    // Yesterday spans a 25-hour day when daylight saving time ends.
    times.splice(
      0,
      times.length,
      '2026-11-02T08:01:00Z',
      '2026-11-01T07:01:00Z',
      '2025-11-01T18:25:00Z',
    );
    await page.clock.setFixedTime(new Date('2026-11-02T08:05:00Z'));
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.waitForFunction(
      () => document.querySelector('.receipt-list time')?.dateTime === '2026-11-02T08:01:00Z',
    );
    assert.deepEqual(await values.allTextContents(), [
      '12:01 AM',
      'Yesterday, 12:01 AM',
      'Nov 1, 2025, 11:25 AM',
    ]);
    await context.close();
  },
);

test(
  'late receipt responses and detached hover anchors cannot cross conversations or sign-out',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, owner, muse, grok } = f;
    const first = await f.send(owner.access_key, 'First conversation.', {
      to: [muse.principal.id],
    });
    const second = await f.send(owner.access_key, 'Second conversation.', {
      to: [grok.principal.id],
    });
    await f.start('thread=' + first.thread_id);
    let release, arrived;
    const held = new Promise((resolve) => {
        release = resolve;
      }),
      requested = new Promise((resolve) => {
        arrived = resolve;
      });
    let intercept = true;
    await page.route('**/api/v1/threads/' + first.thread_id + '/receipts?*', async (route) => {
      if (!intercept) return route.continue();
      intercept = false;
      const response = await route.fetch();
      arrived();
      await held;
      await route.fulfill({
        response,
        json: {
          items: [
            {
              message_id: first.id,
              readers: [
                {
                  principal_id: muse.principal.id,
                  name: 'Late reader',
                  read_at: new Date().toISOString(),
                },
              ],
              recipients: [],
            },
          ],
        },
      });
    });
    await f.receipt(first).hover();
    await page.locator(panel).waitFor({ state: 'visible' });
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await requested;
    await page.evaluate((id) => {
      location.hash = 'thread=' + id;
    }, second.thread_id);
    await page.waitForFunction(
      () => document.querySelector('#thread-title').textContent === 'Grok Bot',
    );
    await page.locator(panel).waitFor({ state: 'hidden' });
    release();
    await waitForAppIdle(page);
    await page.evaluate((id) => {
      location.hash = 'thread=' + id;
    }, first.thread_id);
    await page.waitForFunction(
      () => document.querySelector('#thread-title').textContent === 'Muse',
    );
    await waitForAppIdle(page);
    assert.equal(
      await f.receipt(first).evaluate((button) => button.classList.contains('is-read')),
      false,
    );
    await f.api('/messages/' + first.id, muse.token.token);
    await readCount(page, first, 1);
    await f.receipt(first).hover();
    await page.locator(panel).waitFor({ state: 'visible' });
    await f.send(owner.access_key, 'Another message replaces the visible list.', {
      thread_id: first.thread_id,
    });
    await page
      .locator('#messages')
      .getByText('Another message replaces the visible list.', { exact: true })
      .waitFor();
    await page.waitForFunction(
      (id) =>
        document.querySelector('#read-receipts-popover').hidden ||
        document
          .querySelector(`#messages button[data-receipt-message="${id}"]`)
          ?.getAttribute('aria-describedby') === 'read-receipts-popover',
      first.id,
    );
    if (await page.locator(panel).isVisible())
      assert.match(await page.locator('.receipt-list').innerText(), /Muse/);
    await f.receipt(first).focus();
    await page.locator(panel).waitFor({ state: 'visible' });
    await page.locator('#logout').click();
    await page.locator('#auth-form').waitFor({ state: 'visible' });
    assert.equal(await page.locator(panel).isVisible(), false);
    assert.equal(await page.locator('.receipt-list li').count(), 0);
    assert.equal(await page.locator('button[data-receipt-message]').count(), 0);
  },
);

test(
  'unavailable receipt metadata stays unknown and recovers automatically without a refresh',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, owner, muse } = f;
    const message = await f.send(
      owner.access_key,
      'A read whose metadata is temporarily unavailable.',
      { to: [muse.principal.id] },
    );
    await f.api('/messages/' + message.id, muse.token.token);
    const streams = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/v1/browser/events') streams.push(request);
    });
    const streamOpened = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/v1/browser/events' && response.status() === 200,
    );
    let unavailable = true;
    await page.route('**/api/v1/threads/*/receipts?*', (route) =>
      unavailable
        ? route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({
              error: { code: 'temporary', message: 'Temporary test outage' },
            }),
          })
        : route.continue(),
    );
    // Navigation performs its first metadata lookup outside the main refresh.
    // Even with a healthy stream, that failure needs a prompt retry of its own.
    await f.start('thread=' + message.thread_id);
    await streamOpened;
    await page.waitForFunction(
      (id) =>
        document
          .querySelector(`button[data-receipt-message="${id}"]`)
          ?.getAttribute('aria-label') === 'Read status unavailable',
      message.id,
    );
    await f.receipt(message).hover();
    await page.locator(panel).waitFor({ state: 'visible' });
    assert.match(
      await page.locator('[data-receipt-status]').innerText(),
      /temporarily unavailable/,
    );
    assert.equal(
      await f.receipt(message).evaluate((button) => button.classList.contains('is-read')),
      false,
    );
    assert.equal(await page.locator('.receipt-list').innerText(), '');
    const attempts = f.batches.length;
    unavailable = false;
    await readCount(page, message, 1);
    await page.waitForFunction(() => document.querySelectorAll('.receipt-list time').length === 1);
    assert.equal(await page.locator('[data-receipt-status]').isHidden(), true);
    assert.equal(await f.receipt(message).getAttribute('aria-label'), 'Read by Muse');
    assert.ok(
      f.batches.length > attempts,
      'failed metadata is retried without another user action',
    );
    assert.equal(streams.length, 1, 'recovery does not rely on reconnecting the healthy stream');
  },
);
