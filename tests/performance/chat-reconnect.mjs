// Run node --test tests/performance/chat-reconnect.mjs on each build.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { nativeBrowserFixture, waitForAppIdle } from '../helpers/native-browser.mjs';

// Withhold one snapshot or transcript on its original socket, or slow down both reads.
function network(server, mode) {
  let stream, stall;
  const snapshots = [];
  const slow = mode.includes('slow');
  const heldPath = mode.includes('transcript') ? '/api/v1/team' : '/api/v1/browser/changes';
  server.prependListener('request', (request, response) => {
    const path = request.url.split('?')[0];
    if (path === '/api/v1/browser/events') stream = response;
    if (path === '/api/v1/browser/changes') snapshots.push(performance.now());
    if (stall && path === heldPath) {
      response.end = () => response;
      stall.resolve();
      stall = null;
      return;
    }
    if (slow && ['/api/v1/browser/changes', '/api/v1/team'].includes(path)) {
      const end = response.end.bind(response);
      response.end = (...args) => {
        setTimeout(() => end(...args), 250);
        return response;
      };
    }
  });
  return {
    snapshots,
    cut: () => stream.socket.destroy(),
    hold() {
      stall = Promise.withResolvers();
      return stall.promise;
    },
  };
}

function watchMarker() {
  const list = document.querySelector('#messages');
  const observer = new MutationObserver(() => {
    if (!list.textContent.includes('Marker item')) return;
    observer.disconnect();
    requestAnimationFrame(() => {
      window.firstFrameMs = Math.round(performance.now() - start);
    });
  });
  observer.observe(list, { subtree: true, childList: true });
  const start = performance.now();
}

async function measure(t, mode) {
  const f = await nativeBrowserFixture(t);
  assert.match(f.base, /^http:\/\/127\.0\.0\.1:/);
  const link = network(f.app.server, mode);
  const { page } = f;
  for (let i = 0; i < 20; i++) await f.send(f.owner, 'Preparation item ' + i);
  await f.start();
  if (mode.includes('stalled')) {
    const held = link.hold();
    await f.send(f.muse, 'First notification');
    await held;
  }
  const offline = mode.includes('offline');
  if (offline) {
    await page.context().setOffline(true);
    await page.waitForFunction(() => !navigator.onLine);
    await delay(120);
  }
  if (mode.includes('stream')) link.cut();
  link.snapshots.length = 0;
  await page.evaluate(watchMarker);
  const start = performance.now();
  await f.send(f.muse, 'Marker item');
  if (offline) await page.context().setOffline(false);
  await page.waitForFunction(() => window.firstFrameMs !== undefined, null, { timeout: 50000 });
  await waitForAppIdle(page);
  t.diagnostic(
    JSON.stringify({
      mode,
      node: process.version,
      chromium: f.browser.version(),
      firstFrameMs: await page.evaluate(() => window.firstFrameMs),
      snapshotMs: link.snapshots.map((time) => Math.round(time - start)),
    }),
  );
}

for (const mode of [
  'healthy',
  'slow',
  'offline',
  'offline stalled',
  'offline stalled slow',
  'stream',
  'stream stalled',
  'stream stalled transcript',
])
  test(mode, { timeout: 65000 }, (t) => measure(t, mode));
