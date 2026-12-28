// Launches the pinned headless Chromium for browser tests and saves their CI screenshots.
// Honours OPENRELAY_BROWSER_CHANNEL.
import assert from 'node:assert/strict';
import { after } from 'node:test';
import { chromium } from 'playwright';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

// Use the full pinned Chromium in headless mode: the separate headless shell
// does not expose native notification permissions. Local channel overrides and
// the installed-Chrome fallback remain available.
export async function launchBrowser() {
  const channel = process.env.OPENRELAY_BROWSER_CHANNEL;
  const options = { headless: true, channel: 'chromium' };
  if (channel) options.channel = channel;
  else if (
    !existsSync(chromium.executablePath()) &&
    process.platform === 'darwin' &&
    existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
  )
    options.channel = 'chrome';
  return chromium.launch(options);
}

// Node runs each test file in its own worker. Share only Chromium, never a context:
// every newPage() gets its own cookies, storage, permissions and service workers.
let chromiumWorker;
if (process.env.NODE_TEST_CONTEXT) after(async () => (await chromiumWorker)?.close());

export async function testPage(t, options, launch = launchBrowser) {
  const shared = process.env.NODE_TEST_CONTEXT && launch === launchBrowser;
  const browser = await (shared ? (chromiumWorker ??= launch()) : launch());
  if (!shared) t.after(() => browser.close());
  const page = await browser.newPage(options);
  if (shared) t.after(() => page.context().close());
  return { browser, page };
}

// Playwright creates parent directories for both Page and Locator screenshots.
export function captureProof(target, file, options = {}) {
  return target.screenshot({ ...options, path: resolve('test-results', 'browser', file) });
}

export function settleLayout(page) {
  return page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
}

export async function assertNoHorizontalOverflow(page, message) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), message);
}

// Component tests load the actual module graph without a server or a second list of imports.
export async function componentPage(t, html, options) {
  const { page } = await testPage(t, options);
  const errors = [];
  t.after(() => assert.deepEqual(errors, []));
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('http://fixture.test/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/')
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
    if (pathname === '/InterVariable.woff2')
      return route.fulfill({ path: resolve('public' + pathname) });
    if (/^\/scripts\/shared\/[a-z0-9-]+\.mjs$/.test(pathname))
      return route.fulfill({ path: resolve('.' + pathname), contentType: 'text/javascript' });
    if (!/^\/(?:[a-z-]+\/)?[a-z0-9-]+\.(?:js|css)$/.test(pathname))
      return route.fulfill({ status: 404 });
    return route.fulfill({ path: resolve('web' + pathname) });
  });
  await page.goto('http://fixture.test/');
  return page;
}
