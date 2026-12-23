// Browser test fixture: starts a disposable native server and SQLite, opens Chromium and tracks
// requests.
// waitForAppIdle ignores the long-lived event stream.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { createServer } from 'node:net';
import { TEAM_THREAD_ID } from '../../src/conversations/shared-channels.mjs';
import { fixtureApi } from './http.mjs';
import { nativeServer } from './native-server.mjs';
import { launchBrowser } from './browser.mjs';

const requests = new WeakMap();
export function trackRequests(page) {
  const state = { active: new Set(), changed: Date.now(), navigation: null };
  requests.set(page, state);
  page.on('request', (request) => {
    // A real main-document navigation replaces the page whose work we await.
    // Canceled old-document requests must not keep the new document busy when
    // terminal events arrive late or are not observed. Hash changes emit no
    // document request and retain pending work. Track the new request below.
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      state.active.clear();
      state.navigation = request;
    }
    if (
      request.resourceType() === 'eventsource' ||
      new URL(request.url()).pathname === '/api/v1/browser/events'
    )
      return;
    state.active.add(request);
    state.changed = Date.now();
  });
  page.on('framenavigated', (frame) => {
    if (frame !== page.mainFrame() || !state.navigation) return;
    // The departing document may enqueue another fetch after navigation starts.
    // Chromium can abandon it at commit without a terminal request event. Only
    // a real document commit replaces that work; hash changes keep it intact.
    const document = state.navigation,
      loading = state.active.has(document);
    state.navigation = null;
    state.active.clear();
    if (loading) state.active.add(document);
    state.changed = Date.now();
  });
  const finished = (request) => {
    if (state.active.delete(request)) state.changed = Date.now();
  };
  page.on('requestfinished', finished);
  page.on('requestfailed', (request) => {
    finished(request);
    if (state.navigation === request) state.navigation = null;
  });
}
// A healthy event stream is intentionally never network-idle. Wait for ordinary
// page requests to settle while preserving all the existing async UI checks.
export async function waitForAppIdle(page, ignored) {
  const state = requests.get(page),
    deadline = Date.now() + 15000;
  assert.ok(state, 'Use the native browser fixture to track app requests.');
  while (
    [...state.active].some((request) => request !== ignored) ||
    Date.now() - state.changed < 500
  ) {
    if (Date.now() >= deadline) {
      // A stalled renderer must not also block the timeout diagnostic.
      assert.fail(
        'App requests did not settle: ' +
          JSON.stringify(
            [...state.active].map((request) => ({
              path: new URL(request.url()).pathname,
              timing: request.timing(),
            })),
          ),
      );
    }
    await new Promise((done) => setTimeout(done, 25));
  }
}

// Hold one request before it reaches the server, or capture its response before a newer write.
export async function holdRequest(page, matcher, { afterFetch = false } = {}) {
  const { promise: held, resolve: release } = Promise.withResolvers();
  const { promise: requested, resolve: arrived } = Promise.withResolvers();
  await page.route(
    matcher,
    async (route) => {
      const response = afterFetch && (await route.fetch());
      arrived(response || route.request());
      await held;
      if (response) await route.fulfill({ response });
      else await route.continue();
    },
    { times: 1 },
  );
  return { release, requested };
}

export function browserTest(name, options, run) {
  test(name, options, async (t) => run(await nativeBrowserFixture(t), t));
}

export async function nativeBrowserFixture(
  t,
  {
    initialize = true,
    assetsDirectory = resolve('public'),
    launch = launchBrowser,
    pageOptions = { viewport: { width: 1280, height: 900 } },
  } = {},
) {
  const socket = createServer();
  await new Promise((done) => socket.listen(0, '127.0.0.1', done));
  const port = socket.address().port;
  await new Promise((done) => socket.close(done));
  let browser;
  const errors = [],
    batches = [];
  // Close the browser before the server. Defer errors so cleanup still runs.
  t.after(async () => {
    await browser?.close().catch((error) => errors.push(error.message));
  });
  const {
    app,
    url: base,
    secret: setupSecret,
  } = await nativeServer(t, {
    port,
    publicUrl: 'http://127.0.0.1:' + port,
    assetsDirectory,
  });
  t.after(() => assert.deepEqual(errors, []));
  browser = await launch();
  const page = await browser.newPage(pageOptions);
  trackRequests(page);
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (/\/threads\/[^/]+\/receipts$/.test(url.pathname)) batches.push(url);
  });
  const api = fixtureApi(base);
  async function send(sender, content, options = {}) {
    const key = sender.access_key ?? sender.token.token;
    const destination = options.to ? options : { thread_id: TEAM_THREAD_ID, ...options };
    return (await api('/messages', key, { type: 'text', content, ...destination })).message;
  }
  if (!initialize) return { app, browser, page, base, api, send, setupSecret };
  const owner = await api('/setup', null, { name: 'Owner', setup_secret: setupSecret });
  async function signIn() {
    const session = await page.request.post(base + '/api/v1/session', {
      headers: { Origin: base },
      data: { access_key: owner.access_key },
    });
    assert.equal(session.status(), 200);
  }
  const muse = await api('/agents', owner.access_key, { name: 'Muse' }),
    grok = await api('/agents', owner.access_key, { name: 'Grok Bot' }),
    codex = await api('/agents', owner.access_key, { name: 'Codex' });
  const team = (await api('/team', owner.access_key)).thread;
  const status = (message) => api('/messages/' + message.id + '/receipts', owner.access_key);
  const receipt = (message, scope = '#messages') =>
    page.locator(`${scope} button[data-receipt-message="${message.id}"]`);
  async function start(hash = '') {
    await page.goto(base + '/#access_key=' + owner.access_key);
    await page.locator('#workspace').waitFor({ state: 'visible' });
    await waitForAppIdle(page);
    if (hash) {
      const current = new URL(page.url()),
        target = new URL(current);
      target.hash = hash;
      if (target.hash === current.hash) return;
      const threadId = new URLSearchParams(target.hash.slice(1)).get('thread') || team.id;
      const path =
        threadId === team.id ? '/api/v1/team' : '/api/v1/threads/' + encodeURIComponent(threadId);
      // Setting a hash returns before its navigation event starts loading. Wait
      // for the destination's initial history, not the old conversation's idle state.
      const destination = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          (url.pathname === path || url.pathname === path + '/topics') &&
          url.searchParams.get('order') === 'desc'
        );
      });
      await Promise.all([
        destination,
        page.evaluate((value) => {
          location.hash = value;
        }, hash),
      ]);
      await waitForAppIdle(page);
    }
  }
  async function refresh() {
    const result = page.waitForResponse((response) =>
      /\/threads\/[^/]+\/receipts$/.test(new URL(response.url()).pathname),
    );
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await result;
    await waitForAppIdle(page);
  }
  return {
    app,
    browser,
    page,
    base,
    api,
    owner,
    muse,
    grok,
    codex,
    team,
    send,
    status,
    receipt,
    signIn,
    start,
    refresh,
    batches,
  };
}
