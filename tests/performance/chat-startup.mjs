// After npm run build:server, run node --test tests/performance/chat-startup.mjs.
// The fixture supplies all credentials, users and messages on loopback.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture, trackRequests, waitForAppIdle } from '../helpers/native-browser.mjs';

const delayMs = 100;
const trials = 3;

// Hold delivery of every API response to the app by the same amount. Static assets, server
// work and EventSource are real. This isolates the cost of sequential API responses.
function instrument(delay) {
  const fetch = window.fetch;
  window.requests = [];
  window.fetch = async (...args) => {
    const path = new URL(args[0], location.href).pathname;
    if (!path.startsWith('/api/v1/')) return fetch(...args);
    const request = { path: path.slice(7), start: Math.round(performance.now()) };
    window.requests.push(request);
    const response = await fetch(...args);
    await new Promise((done) => setTimeout(done, delay));
    request.end = Math.round(performance.now());
    return response;
  };
  const observer = new MutationObserver(() => {
    if (!document.querySelector('#messages')?.textContent.includes('Preparation item 20')) return;
    observer.disconnect();
    requestAnimationFrame(() => {
      window.firstFrame = Math.round(performance.now());
    });
  });
  observer.observe(document, { childList: true, subtree: true });
}

async function measure(page) {
  await page.waitForFunction(() => window.firstFrame !== undefined);
  await waitForAppIdle(page);
  return page.evaluate(() => {
    const start = window.requests.find((request) => request.path === '/me').start;
    return {
      frameMs: window.firstFrame,
      fromMeMs: window.firstFrame - start,
      calls: window.requests.length,
      trace: window.requests
        .filter((request) => request.start < window.firstFrame)
        .map((request) => [request.path, request.start - start, request.end - start]),
    };
  });
}

test('Time to first Team frame with controlled API latency', { timeout: 90000 }, async (t) => {
  const f = await nativeBrowserFixture(t);
  assert.match(f.base, /^http:\/\/127\.0\.0\.1:/);
  for (let i = 1; i <= 20; i++)
    await f.send(f.owner.access_key, 'Preparation item ' + i, { thread_id: f.team.id });
  t.diagnostic(JSON.stringify({ node: process.version, chromium: f.browser.version(), delayMs }));
  const signedOut = [];
  f.page.on('response', (response) => {
    const path = new URL(response.url()).pathname;
    if (path.startsWith('/api/v1/')) signedOut.push([path.slice(7), response.status()]);
  });
  await f.page.addInitScript(instrument, delayMs);
  const start = performance.now();
  await f.page.goto(f.base);
  await f.page.locator('#auth-form').waitFor();
  t.diagnostic(JSON.stringify({ signedOutMs: Math.round(performance.now() - start), signedOut }));
  for (let i = 0; i < trials; i++) {
    const page = await f.browser.newPage({ viewport: { width: 1280, height: 900 } });
    trackRequests(page);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.addInitScript(instrument, delayMs);
    await page.goto(f.base + '/#access_key=' + f.owner.access_key);
    const cold = await measure(page);
    await page.reload();
    const restored = await measure(page);
    t.diagnostic(JSON.stringify({ cold, restored }));
    assert.deepEqual(errors, []);
    await page.close();
  }
});
