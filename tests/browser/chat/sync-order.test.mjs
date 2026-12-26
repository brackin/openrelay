import { test } from 'node:test';
import { holdFirst } from '../../helpers/chat-browser.mjs';
import assert from 'node:assert/strict';
import {
  browserTest,
  holdRequest,
  nativeBrowserFixture as fixture,
  waitForAppIdle,
} from '../../helpers/native-browser.mjs';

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

// Opens the app, holds the first sync where matches says, then signs in again through a private
// link while it waits. Resolves once the new sign-in has settled, with the held request.
async function replaceHeldSync(f, matches, hash = '') {
  const { page, base, owner } = f;
  const hold = await holdFirst(page, matches);
  await page.goto(`${base}/#access_key=${owner.access_key}${hash}`);
  const held = await hold.reached;
  await page.evaluate((key) => {
    location.hash = '#access_key=' + key;
  }, owner.access_key);
  await page.locator('#workspace').waitFor({ state: 'visible' });
  await page.locator('#messages .message').first().waitFor();
  await waitForAppIdle(page, held);
  return async (fail) => {
    await hold.release(fail);
    await waitForAppIdle(page);
  };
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
    await f.send(f.muse, 'Context before signing in again.');
    const release = await replaceHeldSync(f, matches);
    const later = recordWork(page);
    await release();
    assert.deepEqual(later, [], 'the replaced sync must not load or refresh anything');
    assert.equal(await page.locator('#workspace-error').isHidden(), true);
  });

test('a sync replaced while the new sign-in is being exchanged does no more work', async (t) => {
  const f = await fixture(t),
    { page, base, owner } = f;
  await f.send(f.muse, 'Context before signing in again.');
  const changes = await holdFirst(page, (request) => path(request) === '/api/v1/browser/changes');
  await page.goto(`${base}/#access_key=${owner.access_key}`);
  await changes.reached;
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
  await changes.release();
  await waitForAppIdle(page, signing);
  assert.deepEqual(later, [], 'the replaced sync must not bootstrap the cleared roster');
  await exchange.release();
  await page.locator('#messages .message').first().waitFor();
});

test('a replaced DM bootstrap cannot reveal its linked row in the new session', async (t) => {
  const f = await fixture(t),
    { page } = f;
  const message = await f.send(f.muse, 'Linked direct message', {
    to: [f.owner.principal.id],
  });
  await f.send(f.muse, 'New session opens Team');
  const release = await replaceHeldSync(
    f,
    (request) =>
      path(request) === '/api/v1/threads/' + message.thread_id &&
      new URL(request.url()).searchParams.has('order'),
    `&thread=${message.thread_id}&message=${message.id}`,
  );
  const later = recordWork(page);
  await release();
  assert.deepEqual(later, []);
  assert.equal(await page.locator('#messages .is-targeted').count(), 0);
  assert.equal(await page.locator('#thread-title').innerText(), 'Team');
  assert.equal(await page.locator('#main-message').inputValue(), '');
});

test('a sync replaced while opening a linked message does no more work', async (t) => {
  const f = await fixture(t),
    { page } = f;
  const message = await f.send(f.muse, 'The linked message.');
  const release = await replaceHeldSync(
    f,
    (request) => path(request) === '/api/v1/messages/' + message.id,
    `&thread=${f.team.id}&message=${message.id}`,
  );
  const hash = await page.evaluate(() => location.hash),
    later = recordWork(page);
  await release();
  assert.deepEqual(later, [], 'the replaced sync must not refresh anything after the link');
  assert.equal(await page.evaluate(() => location.hash), hash);
});

test('a failure of a sync replaced by a new sign-in is not shown', async (t) => {
  const f = await fixture(t),
    { page } = f;
  await f.send(f.muse, 'Context before signing in again.');
  const release = await replaceHeldSync(
    f,
    (request) => path(request) === '/api/v1/browser/changes',
  );
  await release(true);
  assert.equal(await page.locator('#workspace-error').isHidden(), true);
  assert.equal(await page.locator('#workspace-error-text').textContent(), '');
});

test('a late snapshot cannot detach the new sign-in’s slow read during reconnect', async (t) => {
  const { page, base, owner, muse, send } = await fixture(t);
  const old = await holdFirst(page, (request) => path(request) === '/api/v1/browser/changes');
  await page.goto(base + '/#access_key=' + owner.access_key);
  await old.reached;
  const next = await holdRequest(page, '**/api/v1/browser/changes');
  try {
    await page.evaluate((key) => {
      location.hash = 'access_key=' + key;
    }, owner.access_key);
    const held = await next.requested;
    await old.release(true);
    const arrival = await send(muse, 'Arrived during sign-in');
    await waitForAppIdle(page, held);
    assert.equal(await page.locator('#workspace-error').isHidden(), true);
    assert.equal(
      await page.locator('#messages .message').count(),
      0,
      'ready did not replace the read',
    );
    await page.context().setOffline(true);
    await page.waitForFunction(() => !navigator.onLine);
    await page.context().setOffline(false);
    await page
      .locator(`#messages .message[data-message="${arrival.id}"]`)
      .waitFor({ timeout: 6000 });
  } finally {
    next.release();
  }
});

browserTest(
  'the first snapshot overlaps identity, then the roster loads once before Team',
  { timeout: 30000 },
  async ({ page, send, owner, base, muse }) => {
    await send(owner, 'The first visible row');
    const identity = await holdFirst(page, (request) => path(request) === '/api/v1/me');
    const changes = await holdFirst(page, (request) => path(request) === '/api/v1/browser/changes');
    const calls = recordWork(page);
    try {
      await page.goto(base + '/#access_key=' + owner.access_key);
      await Promise.all([identity.reached, changes.reached]);
      assert.deepEqual(calls, ['/api/v1/session', '/api/v1/me']);
      await identity.release();
      await page.locator('#workspace').waitFor();
      assert.deepEqual(calls, ['/api/v1/session', '/api/v1/me']);
    } finally {
      await changes.release();
    }
    await page.locator('#messages .message').waitFor();
    await waitForAppIdle(page);
    assert.equal(calls.filter((call) => call === '/api/v1/threads').length, 1);
    const roster = calls.indexOf('/api/v1/principals');
    assert.ok(roster >= 0 && roster < calls.indexOf('/api/v1/team'));
    const dm = await send(muse, 'A new conversation', {
      to: [owner.principal.id],
    });
    await page.locator(`[data-action="thread"][data-id="${dm.thread_id}"]`).waitFor();
    assert.ok(calls.filter((call) => call === '/api/v1/threads').length > 1);
  },
);

test('a failed first roster loads no transcript or human reads until Retry', async (t) => {
  const f = await fixture(t),
    { page } = f;
  await f.send(f.muse, 'Only mark this after Retry');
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

test('a signed-out or agent identity cannot open browser chat even with a failed snapshot', async (t) => {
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

  // Reject unexpected identities at boot, before reading any messages.
  await page.route('**/api/v1/me', (route) =>
    route.fulfill({ status: 200, json: { principal: f.muse.principal } }),
  );
  await page.goto(f.base);
  await page.locator('#boot-error').waitFor();
  assert.match(await page.innerText('#boot-error-text'), /human account/);
  assert.ok(!calls.includes('/api/v1/principals'));
  assert.ok(!calls.includes('/api/v1/team'));
  assert.ok(!calls.includes('/api/v1/browser/working'));
  assert.ok(!calls.includes('/api/v1/browser/read'));
});

test('the first sync reads the change snapshot before the data it covers, then opens the link', async (t) => {
  const f = await fixture(t),
    { page, base, owner } = f;
  const message = await f.send(f.muse, 'The linked message.');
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
