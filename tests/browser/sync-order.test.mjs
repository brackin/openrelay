import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture as fixture, waitForAppIdle } from '../helpers/native-browser.mjs';

// The chat sync reads the change snapshot, bootstraps the roster, loads the open transcripts, then
// opens a pending link. A sign-in that replaces the identity mid-sync must stop the old sync at
// whichever of those steps it was waiting on.
const path = (request) => new URL(request.url()).pathname;
// Requests a settled, signed-in page keeps making on its own.
const POLLING = new Set([
  '/api/v1/browser/changes',
  '/api/v1/agents/presence',
  '/api/v1/browser/events',
]);
// Records the API requests a page makes from now on, other than polling.
function recordWork(page) {
  const paths = [];
  page.on('request', (request) => {
    if (path(request).startsWith('/api/') && !POLLING.has(path(request))) paths.push(path(request));
  });
  return paths;
}
const transcript = (request) =>
  ['/api/v1/team', '/api/v1/team/topics'].includes(path(request)) &&
  new URL(request.url()).searchParams.get('order') === 'desc';

// Holds the first request that matches until released, then sends it on or fails it.
async function holdFirst(page, matches) {
  let arrived, release;
  const reached = new Promise((done) => {
      arrived = done;
    }),
    outcome = new Promise((done) => {
      release = done;
    });
  let held = null;
  await page.route('**/api/v1/**', async (route) => {
    if (held || !matches(route.request())) return route.fallback();
    held = route.request();
    arrived(held);
    const decision = await outcome;
    if (decision === 'fail' || decision === 'missing')
      await route.fulfill({
        status: decision === 'missing' ? 404 : 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: { message: 'The replaced sync failed.' } }),
      });
    else await route.continue();
  });
  return { reached, release };
}

// Waits until no request other than ignored is open, and none has started for half a second.
function trackOpenRequests(page) {
  const open = new Set();
  let changed = Date.now();
  page.on('request', (request) => {
    if (path(request) === '/api/v1/browser/events') return;
    open.add(request);
    changed = Date.now();
  });
  const finished = (request) => {
    if (open.delete(request)) changed = Date.now();
  };
  page.on('requestfinished', finished);
  page.on('requestfailed', finished);
  return async (ignored = null) => {
    const deadline = Date.now() + 12000;
    while ([...open].some((request) => request !== ignored) || Date.now() - changed < 500) {
      assert.ok(Date.now() < deadline, 'the page did not settle');
      await new Promise((done) => setTimeout(done, 25));
    }
  };
}

// Opens the app, holds the first sync where matches says, then signs in again through a private
// link while it waits. Resolves once the new sign-in has settled, with the held request.
async function replaceHeldSync(f, matches, hash = '') {
  const { page, base, owner } = f;
  const settled = trackOpenRequests(page),
    hold = await holdFirst(page, matches);
  await page.goto(`${base}/#access_key=${owner.access_key}${hash}`);
  const held = await hold.reached;
  await page.evaluate((key) => {
    location.hash = '#access_key=' + key;
  }, owner.access_key);
  await page.locator('#workspace').waitFor({ state: 'visible' });
  await page.locator('#messages .message').first().waitFor();
  await settled(held);
  return { held, settled, release: hold.release };
}

const stages = [
  ['change snapshot', (request) => path(request) === '/api/v1/browser/changes'],
  ['roster bootstrap', (request) => path(request) === '/api/v1/principals'],
  ['transcript', transcript],
];
for (const [stage, matches] of stages)
  test(`a sync replaced by a new sign-in while waiting on its ${stage} does no more work`, async (t) => {
    const f = await fixture(t),
      { page } = f;
    await f.send(f.muse.token.token, 'Context before signing in again.', { thread_id: f.team.id });
    const { held, settled, release } = await replaceHeldSync(f, matches);
    const later = recordWork(page);
    const answered = page.waitForEvent('requestfinished', (request) => request === held);
    release('continue');
    await answered;
    await settled();
    assert.deepEqual(later, [], 'the replaced sync must not load or refresh anything');
    assert.equal(await page.locator('#workspace-error').isHidden(), true);
  });

test('a sync replaced while the new sign-in is being exchanged does no more work', async (t) => {
  const f = await fixture(t),
    { page, base, owner } = f;
  await f.send(f.muse.token.token, 'Context before signing in again.', { thread_id: f.team.id });
  const settled = trackOpenRequests(page),
    changes = await holdFirst(page, (request) => path(request) === '/api/v1/browser/changes');
  await page.goto(`${base}/#access_key=${owner.access_key}`);
  const held = await changes.reached;
  // Signing in again clears the roster at once, before the new session exists.
  const exchange = await holdFirst(
    page,
    (request) => path(request) === '/api/v1/session' && request.method() === 'POST',
  );
  await page.evaluate((key) => {
    location.hash = '#access_key=' + key;
  }, owner.access_key);
  const signing = await exchange.reached;
  const later = recordWork(page);
  const answered = page.waitForEvent('requestfinished', (request) => request === held);
  changes.release('continue');
  await answered;
  await settled(signing);
  assert.deepEqual(later, [], 'the replaced sync must not bootstrap the cleared roster');
  exchange.release('continue');
  await page.locator('#messages .message').first().waitFor();
});

test('a replaced DM bootstrap cannot reveal its linked row in the new session', async (t) => {
  const f = await fixture(t),
    { page } = f;
  const message = await f.send(f.muse.token.token, 'Linked direct message', {
    to: [f.owner.principal.id],
  });
  await f.send(f.muse.token.token, 'New session opens Team', { thread_id: f.team.id });
  const { held, settled, release } = await replaceHeldSync(
    f,
    (request) =>
      path(request) === '/api/v1/threads/' + message.thread_id &&
      new URL(request.url()).searchParams.has('order'),
    `&thread=${message.thread_id}&message=${message.id}`,
  );
  const later = recordWork(page);
  const answered = page.waitForEvent('requestfinished', (request) => request === held);
  release('continue');
  await answered;
  await settled();
  assert.deepEqual(later, []);
  assert.equal(await page.locator('#messages .is-targeted').count(), 0);
  assert.equal(await page.locator('#thread-title').innerText(), 'Team');
  assert.equal(await page.locator('#main-message').inputValue(), '');
});

test('a sync replaced while opening a linked message does no more work', async (t) => {
  const f = await fixture(t),
    { page } = f;
  const message = await f.send(f.muse.token.token, 'The linked message.', {
    thread_id: f.team.id,
  });
  const { held, settled, release } = await replaceHeldSync(
    f,
    (request) => path(request) === '/api/v1/messages/' + message.id,
    `&thread=${f.team.id}&message=${message.id}`,
  );
  const hash = await page.evaluate(() => location.hash),
    later = recordWork(page);
  const answered = page.waitForEvent('requestfinished', (request) => request === held);
  release('continue');
  await answered;
  await settled();
  assert.deepEqual(later, [], 'the replaced sync must not refresh anything after the link');
  assert.equal(await page.evaluate(() => location.hash), hash);
});

test('a failure of a sync replaced by a new sign-in is not shown', async (t) => {
  const f = await fixture(t),
    { page } = f;
  await f.send(f.muse.token.token, 'Context before signing in again.', { thread_id: f.team.id });
  const { held, settled, release } = await replaceHeldSync(
    f,
    (request) => path(request) === '/api/v1/browser/changes',
  );
  const answered = page.waitForEvent('requestfinished', (request) => request === held);
  release('fail');
  await answered;
  await settled();
  assert.equal(await page.locator('#workspace-error').isHidden(), true);
  assert.equal(await page.locator('#workspace-error-text').textContent(), '');
});

test(
  'the first snapshot overlaps identity, then the roster loads once before Team',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await f.send(f.owner.access_key, 'The first visible row', { thread_id: f.team.id });
    const identity = await holdFirst(page, (request) => path(request) === '/api/v1/me');
    const changes = await holdFirst(page, (request) => path(request) === '/api/v1/browser/changes');
    const calls = recordWork(page);
    try {
      await page.goto(f.base + '/#access_key=' + f.owner.access_key);
      await Promise.all([identity.reached, changes.reached]);
      assert.deepEqual(calls, ['/api/v1/session', '/api/v1/me']);
      identity.release('continue');
      await page.locator('#workspace').waitFor();
      assert.deepEqual(calls, ['/api/v1/session', '/api/v1/me']);
    } finally {
      identity.release('continue');
      changes.release('continue');
    }
    await page.locator('#messages .message').waitFor();
    await waitForAppIdle(page);
    assert.equal(calls.filter((call) => call === '/api/v1/threads').length, 1);
    const roster = calls.indexOf('/api/v1/principals');
    assert.ok(roster >= 0 && roster < calls.indexOf('/api/v1/team'));
    const dm = await f.send(f.muse.token.token, 'A new conversation', {
      to: [f.owner.principal.id],
    });
    await page.locator(`[data-action="thread"][data-id="${dm.thread_id}"]`).waitFor();
    assert.ok(calls.filter((call) => call === '/api/v1/threads').length > 1);
  },
);

test('a missing snapshot on a superseded sign-in cannot disable the new session’s snapshots', async (t) => {
  const f = await fixture(t),
    { page } = f;
  await f.send(f.owner.access_key, 'Current session', { thread_id: f.team.id });
  const { held, settled, release } = await replaceHeldSync(
    f,
    (request) => path(request) === '/api/v1/browser/changes',
  );
  const answered = page.waitForEvent('requestfinished', (request) => request === held);
  release('missing');
  await answered;
  await settled();
  const next = page.waitForResponse('**/api/v1/browser/changes', { timeout: 5000 });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  assert.equal((await next).status(), 200);
});

test('a failed first roster loads no transcript or human reads until Retry', async (t) => {
  const f = await fixture(t),
    { page } = f;
  await f.send(f.muse.token.token, 'Only mark this after Retry', { thread_id: f.team.id });
  await page.route('**/api/v1/principals', (route) =>
    route.fulfill({ status: 503, json: { error: { message: 'Roster unavailable' } } }),
  );
  const calls = recordWork(page);
  await f.start();
  await page.locator('#workspace-error').waitFor();
  assert.ok(!calls.includes('/api/v1/team'));
  assert.ok(!calls.includes('/api/v1/browser/read'));
  await page.unroute('**/api/v1/principals');
  await page.locator('#retry-refresh').click();
  await page.locator('#messages .message').waitFor();
  await waitForAppIdle(page);
  assert.equal(calls.filter((call) => call === '/api/v1/browser/read').length, 1);
});

test('signed-out and agent pages ignore a failed early snapshot', async (t) => {
  const f = await fixture(t),
    { page } = f;
  await page.route('**/api/v1/browser/changes', (route) =>
    route.fulfill({ status: 503, json: { error: { message: 'Snapshot unavailable' } } }),
  );
  const calls = recordWork(page);
  await page.goto(f.base);
  await page.locator('#auth-form').waitFor();
  assert.equal(new URL(page.url()).pathname, '/manage.html');
  assert.ok(!calls.includes('/api/v1/principals'));
  assert.ok(!calls.includes('/api/v1/team'));

  // Simulate an agent identity as in agents-working. It polls without a human snapshot.
  await page.route('**/api/v1/me', (route) =>
    route.fulfill({ status: 200, json: { principal: f.muse.principal } }),
  );
  await f.send(f.owner.access_key, 'A row for the agent view', { thread_id: f.team.id });
  await f.start();
  await page.locator('#messages .message').waitFor();
  assert.equal(await page.locator('#workspace-error').isHidden(), true);
  assert.ok(!calls.includes('/api/v1/browser/working'));
  assert.ok(!calls.includes('/api/v1/browser/read'));
});

test('the first sync reads the change snapshot before the data it covers, then opens the link', async (t) => {
  const f = await fixture(t),
    { page, base, owner } = f;
  const message = await f.send(f.muse.token.token, 'The linked message.', {
    thread_id: f.team.id,
  });
  const names = new Map([
    ['/api/v1/browser/changes', 'changes'],
    ['/api/v1/principals', 'roster'],
    ['/api/v1/messages/' + message.id, 'link'],
  ]);
  const order = [];
  page.on('request', (request) => {
    const name = transcript(request) ? 'transcript' : names.get(path(request));
    if (name) order.push(name);
  });
  await page.goto(
    `${base}/#access_key=${owner.access_key}&thread=${f.team.id}&message=${message.id}`,
  );
  await page.locator('#workspace').waitFor({ state: 'visible' });
  const deadline = Date.now() + 10000;
  while (!order.includes('link') && Date.now() < deadline)
    await new Promise((done) => setTimeout(done, 25));
  await waitForAppIdle(page);
  const first = (name) => order.indexOf(name);
  assert.ok(first('changes') >= 0 && first('changes') < first('roster'), order.join(' '));
  assert.ok(first('changes') < first('transcript'), order.join(' '));
  // The link opens in the same sync that loaded its conversation, before the next sync starts.
  const next = order.indexOf('changes', first('changes') + 1);
  assert.ok(first('link') > first('transcript'), order.join(' '));
  assert.ok(next < 0 || first('link') < next, order.join(' '));
});

test('a server without the change snapshot still loads the chat and is not asked again', async (t) => {
  const f = await fixture(t),
    { page } = f;
  const message = await f.send(f.muse.token.token, 'Loaded without a change snapshot.', {
    thread_id: f.team.id,
  });
  let asked = 0;
  await page.route('**/api/v1/browser/changes', (route) => {
    asked++;
    return route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ error: { message: 'Not found.' } }),
    });
  });
  await f.start();
  await page.locator(`#messages .message[data-message="${message.id}"]`).waitFor();
  assert.equal(await page.locator('#workspace-error').isHidden(), true);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await waitForAppIdle(page);
  assert.equal(asked, 1);
});
