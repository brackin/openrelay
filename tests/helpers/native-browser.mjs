// Browser test fixture: starts a disposable native server and SQLite, opens Chromium and tracks
// requests.
// waitForAppIdle ignores the long-lived event stream.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { fixtureApi } from './http.mjs';
import { nativeServer } from './native-server.mjs';
import { testPage } from './browser.mjs';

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
  return state.active;
}
// A healthy event stream is intentionally never network-idle. Wait for ordinary
// page requests to settle across three polls. Use a UI assertion for delayed
// work like a debounced search. The page clock can be paused in these tests.
export async function waitForAppIdle(page, ignored) {
  const poll = 25,
    state = requests.get(page),
    deadline = Date.now() + 15000;
  assert.ok(state, 'Use the native browser fixture to track app requests.');
  while (
    [...state.active].some((request) => request !== ignored) ||
    Date.now() - state.changed < 3 * poll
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
    await new Promise((done) => setTimeout(done, poll));
  }
}

// Keep interception enabled until teardown. Removing the last route can
// strand unrelated requests when the page starts its next fetch.
export function routeOnce(page, matcher, handle) {
  let taken = false;
  return page.route(matcher, (route) => {
    if (taken) return route.fallback();
    taken = true;
    return handle(route);
  });
}

// Hold one request before it reaches the server, or capture its response before a newer write.
export async function holdRequest(page, matcher, { afterFetch = false } = {}) {
  const { promise: held, resolve: release } = Promise.withResolvers();
  const { promise: requested, resolve: arrived } = Promise.withResolvers();
  await routeOnce(page, matcher, async (route) => {
    const response = afterFetch && (await route.fetch());
    arrived(response || route.request());
    await held;
    if (response) await route.fulfill({ response });
    else await route.continue();
  });
  return { release, requested };
}

export function browserTest(name, options, run) {
  if (typeof options === 'function') {
    run = options;
    options = { timeout: 45000 };
  }
  test(name, options, async (t) => run(await nativeBrowserFixture(t), t));
}

export async function signOut(page) {
  await page.locator('#logout').click();
  await page
    .getByRole('dialog', { name: 'Sign out?' })
    .getByRole('button', { name: 'Sign out', exact: true })
    .click();
}

export async function agentSettingsFixture(t) {
  const f = await nativeBrowserFixture(t);
  await f.start();
  await f.page.goto(f.base + '/agents.html');
  await f.page.locator('.agent-card').first().waitFor();
  return f;
}

export function topicButton(scope, root) {
  return scope.locator(`[data-action="open-topic"][data-id="${root.id}"]`);
}

export function dispatchOnline(page) {
  return page.evaluate(() => window.dispatchEvent(new Event('online')));
}

// The fixture needs its origin before starting SQLite. Another worker can
// claim a released port in that gap. Only retry binding, never a test action.
async function browserServer(t) {
  for (let attempt = 0; ; attempt++) {
    const socket = createServer().listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const { port } = socket.address();
    await new Promise((done) => socket.close(done));
    try {
      return await nativeServer(t, { port, publicUrl: 'http://127.0.0.1:' + port });
    } catch (error) {
      if (error.code !== 'EADDRINUSE' || attempt >= 2) throw error;
    }
  }
}

export async function nativeBrowserFixture(
  t,
  { initialize = true, launch, pageOptions = { viewport: { width: 1280, height: 900 } } } = {},
) {
  // Open the browser before reserving a port. Drop the live stream before server teardown.
  const { browser, page } = await testPage(t, pageOptions, launch);
  const errors = [],
    batches = [];
  const { app, url: base, secret: setupSecret } = await browserServer(t);
  t.after(() => assert.deepEqual(errors, []));
  trackRequests(page);
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (/\/threads\/[^/]+\/receipts$/.test(url.pathname)) batches.push(url);
  });
  const api = fixtureApi(base);
  async function send(sender, content, options = {}) {
    const key = sender.access_key ?? sender.token.token;
    const destination = options.to ? options : { thread_id: 'thr_team', ...options };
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
    await dispatchOnline(page);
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
