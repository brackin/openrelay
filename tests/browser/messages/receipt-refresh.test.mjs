import assert from 'node:assert/strict';
import { jsonInit } from '../../helpers/http.mjs';
import { browserTest, holdRequest, waitForAppIdle } from '../../helpers/native-browser.mjs';

function requested(f) {
  return f.batches.splice(0).map((url) => url.searchParams.get('message_ids').split(','));
}

async function arrive(f, content) {
  const message = await f.send(f.muse, content);
  await f.receipt(message).waitFor({ state: 'attached' });
  await waitForAppIdle(f.page);
  assert.equal(await f.receipt(message).getAttribute('aria-label'), 'No read receipt yet');
  return message;
}

browserTest(
  'Team reuses the current receipt page only across plain arrivals',
  { timeout: 45000 },
  async (f) => {
    const { page, owner, muse, grok } = f;
    const old = await f.send(owner, 'Earlier message');
    await f.api('/messages/' + old.id, muse.token.token);
    await f.start();
    assert.deepEqual(requested(f), [[old.id]]);
    const first = await arrive(f, 'First arrival');
    assert.deepEqual(requested(f), [[first.id]]);
    const second = await arrive(f, 'Second arrival');
    assert.deepEqual(requested(f), [[second.id]]);
    assert.equal(await f.receipt(old).getAttribute('aria-label'), 'Read by Muse');

    // A reader rename moves no receipt cursor. The next Team page carries the new roster.
    const renamed = await fetch(
      f.base + '/api/v1/me',
      jsonInit({ method: 'PATCH', key: muse.token.token, body: { name: 'New name' } }),
    );
    assert.equal(renamed.status, 200);
    await arrive(f, 'After a rename');
    assert.ok(requested(f).flat().includes(old.id));
    assert.equal(await f.receipt(old).getAttribute('aria-label'), 'Read by New name');

    // Hold the snapshot so each mutation and the arrival are observed together.
    for (const change of ['ack', 'read', 'membership']) {
      const held = await holdRequest(page, '**/api/v1/browser/changes');
      const message = await f.send(muse, 'Alongside ' + change);
      try {
        await held.requested;
        if (change === 'ack') await f.api('/messages/' + old.id + '/ack', grok.token.token, {});
        if (change === 'read') await f.api('/messages/' + old.id, grok.token.token);
        if (change === 'membership') {
          await f.api('/agents', owner.access_key, { name: 'New member' });
          await f.api('/team?metadata_only=1', owner.access_key);
        }
      } finally {
        held.release();
      }
      // Wait for the actual batch to paint. Working, presence and the human
      // seen mark can keep issuing independent requests after this point.
      await page
        .locator(`[data-receipt-message="${message.id}"][aria-label="No read receipt yet"]`)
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
  },
);

browserTest(
  'a failed incremental receipt retries and a queued read still updates the older row',
  { timeout: 45000 },
  async (f) => {
    const { page, muse, grok, owner } = f;
    const old = await f.send(owner, 'Read while another receipt loads');
    await f.start();
    requested(f);
    // Keep interception active while parallel unread and notification requests are in flight.
    // Drop one batch only, then let the retry reach the server.
    const receipts = '**/api/v1/threads/*/receipts?*';
    let omitNext = false;
    await page.route(receipts, (route) => {
      if (!omitNext) return route.continue();
      omitNext = false;
      return route.fulfill({ json: { items: [] } });
    });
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
    assert.equal(await f.receipt(old).getAttribute('aria-label'), 'Read by Grok Bot');
    assert.ok(requested(f).flat().includes(old.id));

    omitNext = true;
    const lost = await f.send(muse, 'Missing from the response');
    await page
      .locator('[data-receipt-message="' + lost.id + '"][aria-label="No read receipt yet"]')
      .waitFor();
    await waitForAppIdle(page);
    const [failed, ...retry] = requested(f);
    assert.deepEqual(failed, [lost.id]);
    assert.ok(retry.flat().includes(lost.id));
    assert.equal(await f.receipt(old).getAttribute('aria-label'), 'Read by Grok Bot');
  },
);

browserTest(
  'a standalone ACK prevents reuse on the next DM arrival',
  { timeout: 45000 },
  async (f) => {
    const { page, owner, muse } = f;
    const old = await f.send(owner, 'DM for an agent', { to: [muse.principal.id] });
    const send = (content) => f.send(muse, content, { thread_id: old.thread_id });
    await f.start('thread=' + old.thread_id);
    await f.refresh();
    requested(f);
    const first = await send('Before handling');
    await f.receipt(first).waitFor({ state: 'attached' });
    await waitForAppIdle(page);
    assert.deepEqual(requested(f), [[first.id]]);

    const working = page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/v1/browser/working',
    );
    await f.api('/messages/' + old.id + '/ack', muse.token.token, {});
    await working;
    await waitForAppIdle(page);
    assert.deepEqual(requested(f), [], 'working alone still has its own refresh');
    const second = await send('Already handled');
    await f.receipt(second).waitFor({ state: 'attached' });
    await waitForAppIdle(page);
    assert.ok(requested(f).some((ids) => ids.includes(second.id) && ids.includes(old.id)));
    assert.equal(await f.receipt(old).getAttribute('aria-label'), 'No read receipt yet');
  },
);
