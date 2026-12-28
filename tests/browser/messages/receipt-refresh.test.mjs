import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hint, startChat } from '../../helpers/chat-browser.mjs';
import { componentPage } from '../../helpers/browser.mjs';
import { jsonInit } from '../../helpers/http.mjs';
import {
  browserTest,
  holdRequest,
  routeOnce,
  waitForAppIdle,
} from '../../helpers/native-browser.mjs';

function requested(f) {
  return f.batches.splice(0).map((url) => url.searchParams.get('message_ids').split(','));
}

// The row can be visible while its receipt is still loading. Network idle
// alone can also fall between rendering Team and starting the first batch.
async function waitForReceipt(f, message, label = 'No fetch recorded yet') {
  await f.page
    .locator(`#messages button[data-receipt-message="${message.id}"][aria-label="${label}"]`)
    .waitFor({ state: 'attached' });
  await waitForAppIdle(f.page);
  assert.equal(await f.receipt(message).getAttribute('aria-label'), label);
}

async function arrive(f, content) {
  const message = await f.send(f.muse, content);
  await hint(f.page);
  await waitForReceipt(f, message);
  return message;
}

browserTest('Team reuses the current receipt page only across plain arrivals', async (f) => {
  const { page, owner, muse, grok } = f;
  const old = await f.send(owner, 'Earlier message');
  await f.api('/messages/' + old.id, muse.token.token);
  await startChat(f);
  await waitForReceipt(f, old, 'Fetched by Muse');
  assert.deepEqual(requested(f), [[old.id]]);
  const first = await arrive(f, 'First arrival');
  assert.deepEqual(requested(f), [[first.id]]);
  const second = await arrive(f, 'Second arrival');
  assert.deepEqual(requested(f), [[second.id]]);
  assert.equal(await f.receipt(old).getAttribute('aria-label'), 'Fetched by Muse');

  // A reader rename moves no receipt cursor. The next Team page carries the new roster.
  const renamed = await fetch(
    f.base + '/api/v1/me',
    jsonInit({ method: 'PATCH', key: muse.token.token, body: { name: 'New name' } }),
  );
  assert.equal(renamed.status, 200);
  await arrive(f, 'After a rename');
  assert.ok(requested(f).flat().includes(old.id));
  assert.equal(await f.receipt(old).getAttribute('aria-label'), 'Fetched by New name');

  // Deliver one hint after both writes. A real SSE echo of the previous
  // seen mark could otherwise start a snapshot between these mutations.
  for (const change of ['ack', 'read', 'membership']) {
    const message = await f.send(muse, 'Alongside ' + change);
    if (change === 'ack') await f.api('/messages/' + old.id + '/ack', grok.token.token, {});
    if (change === 'read') await f.api('/messages/' + old.id, grok.token.token);
    if (change === 'membership') {
      await f.api('/agents', owner.access_key, { name: 'New member' });
      await f.api('/team?metadata_only=1', owner.access_key);
    }
    await hint(page);
    // Wait for the actual batch to paint. Working, presence and the human
    // seen mark can keep issuing independent requests after this point.
    await page
      .locator(`[data-receipt-message="${message.id}"][aria-label="No fetch recorded yet"]`)
      .waitFor();
    assert.ok(
      requested(f).some((ids) => ids.includes(old.id) && ids.includes(message.id)),
      change,
    );
    assert.equal(
      await f.receipt(old).locator('[data-receipt-count]').textContent(),
      change === 'ack' ? '1' : '2',
    );
  }
  await f.refresh();
  assert.ok(requested(f).flat().includes(old.id));
});

for (const heldKind of ['receipts', 'reactions']) {
  browserTest(
    'a slow ' + heldKind + ' page does not block the other message details',
    async (f) => {
      const { page, owner, muse } = f;
      const old = await f.send(owner, 'Earlier request');
      await startChat(f);
      const fetched = page.locator(
        '#messages button[data-receipt-message="' + old.id + '"][aria-label="Fetched by Muse"]',
      );
      const reacted = page.locator(
        '#messages [data-reactions-message="' + old.id + '"] [data-reaction-emoji="👍"]',
      );
      const held = await holdRequest(page, '**/api/v1/threads/*/' + heldKind + '?*');
      try {
        await f.send(muse, 'Start both lookups');
        await hint(page);
        const pending = await held.requested;
        await waitForAppIdle(page, pending);
        const reaction = await fetch(
          f.base + '/api/v1/messages/' + old.id + '/reactions',
          jsonInit({ method: 'PUT', key: muse.token.token, body: { emoji: '👍' } }),
        );
        assert.ok(reaction.ok);
        await f.api('/messages/' + old.id, muse.token.token);
        await hint(page);
        const [ready, blocked] = heldKind === 'receipts' ? [reacted, fetched] : [fetched, reacted];
        await ready.waitFor({ state: 'attached', timeout: 6000 });
        assert.equal(await blocked.count(), 0);
      } finally {
        held.release();
      }
      await fetched.waitFor({ state: 'attached' });
      await reacted.waitFor({ state: 'attached' });
    },
  );
}

browserTest(
  'a failed incremental receipt retries and a queued read still updates the older row',
  async (f) => {
    const { page, muse, grok, owner } = f;
    const old = await f.send(owner, 'Read while another receipt loads');
    await f.start();
    await waitForReceipt(f, old);
    requested(f);
    const receipts = '**/api/v1/threads/*/receipts?*';
    const held = await holdRequest(page, receipts, { afterFetch: true });
    const first = await f.send(muse, 'First update');
    try {
      await held.requested;
      assert.deepEqual(requested(f), [[first.id]]);
      await f.api('/messages/' + old.id, grok.token.token);
      const next = await f.send(muse, 'While the batch is pending');
      await f.receipt(next).waitFor({ state: 'attached' });
    } finally {
      held.release();
    }
    await waitForAppIdle(page);
    assert.equal(await f.receipt(old).getAttribute('aria-label'), 'Fetched by Grok Bot');
    assert.ok(requested(f).flat().includes(old.id));

    await routeOnce(page, receipts, (route) => route.fulfill({ json: { items: [] } }));
    const lost = await f.send(muse, 'Missing from the response');
    await page
      .locator('[data-receipt-message="' + lost.id + '"][aria-label="No fetch recorded yet"]')
      .waitFor();
    await waitForAppIdle(page);
    const [failed, ...retry] = requested(f);
    assert.deepEqual(failed, [lost.id]);
    assert.ok(retry.flat().includes(lost.id));
    assert.equal(await f.receipt(old).getAttribute('aria-label'), 'Fetched by Grok Bot');
  },
);

browserTest('a standalone ACK prevents reuse on the next DM arrival', async (f) => {
  const { page, owner, muse } = f;
  const old = await f.send(owner, 'DM for an agent', { to: [muse.principal.id] });
  const send = (content) => f.send(muse, content, { thread_id: old.thread_id });
  await f.start('thread=' + old.thread_id);
  await waitForReceipt(f, old);
  await f.refresh();
  requested(f);
  const first = await send('Before handling');
  await waitForReceipt(f, first);
  assert.deepEqual(requested(f), [[first.id]]);

  const working = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/v1/browser/working',
  );
  await f.api('/messages/' + old.id + '/ack', muse.token.token, {});
  await working;
  await waitForAppIdle(page);
  assert.deepEqual(requested(f), [], 'working alone still has its own refresh');
  const second = await send('Already handled');
  await waitForReceipt(f, second);
  assert.ok(requested(f).some((ids) => ids.includes(second.id) && ids.includes(old.id)));
  assert.equal(await f.receipt(old).getAttribute('aria-label'), 'No fetch recorded yet');
});

browserTest(
  'a standalone ACK retires only the open DM prompt without recording a read',
  async (f) => {
    const { page, owner, muse } = f;
    const direct = { to: [muse.principal.id] };
    const old = await f.send(owner, 'Earlier request', direct);
    const last = await f.send(owner, 'Current request', direct);
    await f.start('thread=' + last.thread_id);
    const line = page.locator('#messages .message-delivery');
    const copy = line.getByRole('button', { name: 'Copy prompt' });
    await copy.waitFor();
    await waitForAppIdle(page);
    requested(f);
    await f.api('/messages/' + last.id + '/ack', muse.token.token, {});
    await line
      .getByRole('button', { name: 'Muse acknowledged delivery' })
      .waitFor({ timeout: 8000 });
    assert.equal(await copy.isVisible(), false);
    assert.equal((await f.status(last)).recipients[0].read_at, null);
    assert.deepEqual(requested(f), [[last.id]]);

    const working = page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/v1/browser/working',
    );
    await f.api('/messages/' + old.id + '/ack', muse.token.token, {});
    await working;
    await waitForAppIdle(page);
    assert.deepEqual(requested(f), [], 'the latest delivery was already cleared');
  },
);

browserTest(
  'only the latest request in my DM shows a check prompt and its delivery evidence',
  async (f) => {
    const { page, owner, muse, send, api } = f;
    const direct = { to: [muse.principal.id] };
    const old = await send(owner, 'Earlier request', direct);
    const last = await send(owner, 'Check this private draft', {
      thread_id: old.thread_id,
      mentions: direct.to,
    });
    await f.start('thread=' + last.thread_id);
    const line = page.locator('#messages .message-delivery');
    const copy = line.getByRole('button', { name: 'Copy prompt' });
    await copy.waitFor();
    assert.equal(await line.count(), 1);
    assert.equal(await page.locator('#messages .message-notified').count(), 0);
    assert.equal(await f.receipt(last).innerText(), 'Ask Muse to check Relay');
    assert.equal(await f.receipt(old).locator('svg').isVisible(), true);
    await page.evaluate(() =>
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async (value) => {
            window.promptText = value;
          },
        },
      }),
    );
    await copy.click();
    await line.getByText('Copied. Paste in the agent’s app.').waitFor();
    const prompt = await page.evaluate(() => window.promptText);
    assert.ok(prompt.includes(last.id) && prompt.includes(muse.principal.id));
    assert.ok(
      !prompt.includes(old.id) &&
        !prompt.includes(last.content) &&
        !prompt.includes(owner.access_key),
    );
    assert.equal((await f.status(last)).recipients[0].read_at, null);
    await api('/messages/' + last.id, muse.token.token);
    await line.getByRole('button', { name: 'Fetched by Muse' }).waitFor();
    assert.equal(await copy.isVisible(), false);
    await f.receipt(last).focus();
    await page
      .locator('#read-receipts-popover .receipt-list')
      .getByText('Muse', { exact: true })
      .waitFor();
    await page.keyboard.press('Escape');
    await api('/messages/' + last.id + '/ack', muse.token.token, {});
    await line
      .getByRole('button', { name: 'Muse acknowledged delivery' })
      .waitFor({ timeout: 8000 });
    await send(muse, 'A separate update', { thread_id: last.thread_id });
    await line.waitFor({ state: 'detached' });
    assert.equal(await f.receipt(last).getAttribute('aria-label'), 'Fetched by Muse');
    assert.equal(await f.receipt(last).locator('svg').isVisible(), true);
  },
);

async function phoneDelivery(t) {
  const page = await componentPage(
    t,
    `
    <meta name="viewport" content="width=device-width">
    <link rel="stylesheet" href="/styles/design-system.css">
    <link rel="stylesheet" href="/styles/chat.css">
    <article class="message is-continuation is-own-latest" style="width: 235px">
      <div class="message-body">
        <div class="message-meta"><time datetime="2026-01-01T00:00:00Z"></time>
          <button class="message-receipt" data-receipt-message="msg_one"></button></div>
        <p class="message-text">Review the launch plan.</p>
        <div class="message-reactions"></div>
      </div>
    </article>`,
    { viewport: { width: 320, height: 640 }, hasTouch: true, isMobile: true },
  );
  await page.evaluate(async () => {
    const { dmDelivery } = await import('/messages/dm-delivery.js');
    const hint = dmDelivery(document.querySelector('.message'), 'agt_one');
    window.showDelivery = ({ other, cleared, name = 'Echo', age = 0, ...status }) =>
      hint.update(
        {
          readers: [],
          recipients: [
            {
              recipient_id: other ? 'agt_other' : 'agt_one',
              kind: 'agent',
              name,
              settled: cleared,
              acked_at: cleared ? '2026-01-01T00:01:00Z' : null,
            },
          ],
        },
        { now: Date.parse('2026-01-01T00:00:00Z') + age, ...status },
      );
  });
  const show = (state) => page.evaluate((args) => window.showDelivery(args), state);
  const line = page.locator('.message-delivery');
  return { show, line };
}

test('phone delivery guidance follows the current receipt and receiving mode even without clipboard access', async (t) => {
  const { show, line } = await phoneDelivery(t);
  const copy = line.getByRole('button', { name: 'Copy prompt' });
  await show({ receiving: 'manual', name: 'a'.repeat(80) });
  for (const control of [copy, line.locator('.message-receipt')]) {
    const bounds = await control.boundingBox();
    assert.ok(bounds.height >= 44 && bounds.x + bounds.width <= 235);
  }
  await copy.tap();
  await line.locator('textarea:focus').waitFor();
  assert.ok(await line.locator('textarea').evaluate((el) => el.selectionEnd === el.value.length));
  await show({ receiving: 'attention' });
  assert.equal(await line.locator('textarea').isVisible(), false);
  await line.getByRole('button', { name: 'Echo may not have been notified' }).waitFor();
  assert.equal(
    await line.getByRole('link', { name: 'Fix notifications' }).getAttribute('href'),
    '/agents.html#wake-agent=agt_one',
  );
  for (const [state, label] of [
    [{ receiving: 'configured', age: 119_999 }, 'Sent to Echo'],
    [{ receiving: 'configured', age: 120_000, working: true }, 'Sent to Echo'],
    [{ receiving: undefined }, 'Sent to Echo'],
    [{ other: true }, 'Sent'],
    [{ failed: true }, 'Status unavailable'],
    [{ cleared: true }, 'Relay cleared this delivery'],
  ]) {
    await show({ receiving: 'manual', ...state });
    await line.getByRole('button', { name: label, exact: true }).waitFor();
    assert.equal(await line.locator('.text-button:visible').count(), 0);
  }
  await show({ receiving: 'configured', age: 120_000 });
  await line.getByRole('button', { name: 'No fetch recorded yet' }).waitFor();
  await line.getByRole('link', { name: 'Check connection' }).waitFor();
});
