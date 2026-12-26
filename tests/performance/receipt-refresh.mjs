// Run with node --test tests/performance/receipt-refresh.mjs after building either revision.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { nativeBrowserFixture, waitForAppIdle } from '../helpers/native-browser.mjs';

const link = {
  offline: false,
  latency: 100,
  downloadThroughput: 128 * 1024,
  uploadThroughput: 128 * 1024,
};

async function transfer(request) {
  const response = await request.response();
  assert.equal(response.status(), 200);
  assert.ok(!response.headers()['content-encoding']);
  const body = await response.body();
  const { responseHeadersSize, responseBodySize } = await request.sizes();
  assert.equal(responseBodySize, body.length);
  const { startTime, responseEnd } = request.timing();
  return {
    start: startTime,
    end: startTime + responseEnd,
    headers: responseHeadersSize,
    body: responseBodySize,
    gzip: gzipSync(body).length,
    items: new URL(request.url()).pathname.endsWith('/receipts')
      ? JSON.parse(body).items
      : undefined,
  };
}

function totals(rows) {
  const sum = (key) => rows.reduce((total, row) => total + row[key], 0);
  return {
    requests: rows.length,
    headers: sum('headers'),
    body: sum('body'),
    gzip: sum('gzip'),
    ms: Math.round(Math.max(...rows.map((r) => r.end)) - Math.min(...rows.map((r) => r.start))),
  };
}

for (const count of [3, 12, 30])
  test('Team receipt traffic with ' + count + ' readers', { timeout: 60000 }, async (t) => {
    const f = await nativeBrowserFixture(t);
    const { page, owner, api, send } = f;
    assert.match(f.base, /^http:\/\/127\.0\.0\.1:/);
    const readers = [f.muse, f.grok, f.codex];
    while (readers.length < count)
      readers.push(await api('/agents', owner.access_key, { name: 'Reader ' + readers.length }));
    const ids = [];
    for (let i = 0; i < 30; i++) ids.push((await send(owner, 'Preparation item ' + i)).id);
    for (const agent of readers) {
      const read = await api('/team?order=desc&after=0&limit=30', agent.token.token);
      assert.equal(read.topics.items.length, 30);
    }
    await f.start();
    assert.equal(
      await f.receipt({ id: ids[0] }).locator('[data-receipt-count]').textContent(),
      String(count),
    );
    const control = async () =>
      (await api('/threads/thr_team/receipts?message_ids=' + ids.join(','), owner.access_key))
        .items;
    const known = await control();
    const session = await page.context().newCDPSession(page);
    await session.send('Network.enable');
    await session.send('Network.emulateNetworkConditions', link);
    t.diagnostic(JSON.stringify({ node: process.version, chromium: f.browser.version(), link }));
    const requests = [];
    page.on('request', (request) => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith('/api/v1/') && pathname !== '/api/v1/browser/events')
        requests.push(request);
    });
    for (let trial = 0; trial < 3; trial++) {
      const message = await send(f.muse, 'New row ' + trial);
      ids.push(message.id);
      await f.receipt(message).waitFor({ state: 'attached' });
      await waitForAppIdle(page);
      const rows = await Promise.all(requests.splice(0).map(transfer));
      const receipts = rows.filter((row) => row.items);
      assert.equal(receipts.length, 1);
      // Independently read every receipt outside the browser. Old rows must still match,
      // and the browser must receive the same new receipt on both versions.
      const all = await control();
      const latest = all.pop();
      assert.deepEqual(all, known);
      assert.equal(latest.message_id, message.id);
      assert.deepEqual(
        receipts[0].items.find((item) => item.message_id === message.id),
        latest,
      );
      known.push(latest);
      t.diagnostic(
        JSON.stringify({
          count,
          trial,
          items: receipts[0].items.length,
          receipts: totals(receipts),
          sync: totals(rows),
        }),
      );
    }
  });
