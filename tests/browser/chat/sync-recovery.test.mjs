import assert from 'node:assert/strict';
import {
  sendWithEnter,
  controlTime,
  startChat,
  hint,
  holdFirst,
} from '../../helpers/chat-browser.mjs';
import {
  browserTest,
  holdRequest,
  routeOnce,
  topicButton,
  waitForAppIdle,
} from '../../helpers/native-browser.mjs';

async function ask(page) {
  await page.locator('#main-message').fill('Can you check this?');
  const sent = await sendWithEnter(page, '#main-message');
  await waitForAppIdle(page);
  return sent;
}
function stallFirst(app, path) {
  const reached = Promise.withResolvers();
  let requests = 0;
  app.server.prependListener('request', (request, response) => {
    if (request.url.split('?')[0] !== path || ++requests !== 1) return;
    response.end = () => response;
    reached.resolve();
  });
  return { reached: reached.promise, requests: () => requests };
}
async function visibility(page, hidden) {
  await page.evaluate((hidden) => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

browserTest(
  'a stuck snapshot from before the tab was hidden cannot delay a foreground reply',
  async (f) => {
    const { page, app, muse, send } = f;
    await startChat(f);
    await page.locator('#new-dm').click();
    await page.locator('#dm-person').selectOption(muse.principal.id);
    await page.locator('#dm-person').press('Meta+Enter');
    await page.waitForFunction(
      () => document.querySelector('#thread-title').textContent === 'Muse',
    );
    await waitForAppIdle(page);
    const sent = await ask(page);
    const held = stallFirst(app, '/api/v1/browser/changes');
    await hint(page);
    await held.reached;
    await visibility(page, true);
    await page.clock.fastForward(1400);
    const reply = await send(muse, 'Replied while hidden', {
      thread_id: sent.thread_id,
      reply_to: sent.id,
    });
    assert.equal(held.requests(), 1);
    await visibility(page, false);
    await waitForAppIdle(page);
    assert.equal(
      await page.locator('#messages .message[data-message="' + reply.id + '"]').count(),
      1,
    );
  },
);

browserTest('a stalled Team count for an awaited reply gets one fresh read', async (f) => {
  const { page, app, muse, send } = f;
  await startChat(f);
  const sent = await ask(page);
  const held = stallFirst(app, '/api/v1/threads/thr_team/topics/status');
  await send(muse, 'Here is the answer', { reply_to: sent.id });
  await hint(page);
  await held.reached;
  await page.clock.fastForward(1300);
  await waitForAppIdle(page);
  assert.equal(held.requests(), 2);
  assert.equal(await topicButton(page, sent).locator('.reply-count-label').innerText(), '1 reply');
});

// A second hint arrives while the first snapshot is in flight.
async function queueDuringRead(page, failure, failTwice = false) {
  const arrived = Promise.withResolvers();
  const fail = Promise.withResolvers();
  let requests = 0;
  await page.route('**/api/v1/browser/changes', async (route) => {
    requests++;
    if (failTwice && requests === 2) {
      await hint(page);
      return route.fulfill(failure);
    }
    if (requests !== 1) return route.continue();
    arrived.resolve();
    await fail.promise;
    await route.fulfill(failure);
  });
  await hint(page);
  await arrived.promise;
  await hint(page);
  fail.resolve();
  await waitForAppIdle(page);
  return () => requests;
}

async function advanceToRetry(page, ms) {
  const request = page.waitForRequest('**/api/v1/browser/changes', { timeout: 5000 });
  await page.clock.fastForward(ms);
  await request;
  await waitForAppIdle(page);
}

browserTest('a queued change can take over one transiently failed snapshot', async (f) => {
  const { page, muse, send } = f;
  await startChat(f);
  const reply = await send(muse, 'A new update');
  const requests = await queueDuringRead(page, {
    status: 503,
    json: { error: { message: 'One failure' } },
  });
  await advanceToRetry(page, 20);
  assert.equal(requests(), 2);
  assert.equal(
    await page.locator('#messages .message[data-message="' + reply.id + '"]').count(),
    1,
  );
});

browserTest('a second 503 with another queued hint still backs off', async (f) => {
  await startChat(f);
  const { page } = f;
  const requests = await queueDuringRead(
    page,
    { status: 503, json: { error: { message: 'Unavailable' } } },
    true,
  );
  await advanceToRetry(page, 20);
  await page.clock.fastForward(7000);
  assert.equal(requests(), 2);
  await advanceToRetry(page, 1100);
  assert.equal(requests(), 3);
});

for (const [status, seconds] of [
  [429, 4],
  [503, 7],
])
  browserTest(
    'queued changes respect ' +
      (status === 429 ? 'rate limiting' : 'Retry-After on a proxy failure'),
    async (f) => {
      const { page } = f;
      await startChat(f);
      const requests = await queueDuringRead(page, {
        status,
        headers: status === 503 ? { 'Retry-After': String(seconds) } : {},
        body: '<html>Try again later</html>',
      });
      await hint(page);
      await page.clock.fastForward(seconds * 1000 - 100);
      await waitForAppIdle(page);
      assert.equal(requests(), 1);
      await advanceToRetry(page, 100);
      assert.equal(requests(), 2);
    },
  );

for (const part of ['me', 'channels', 'principals', 'threads'])
  browserTest(
    'opening Team replaces only a stuck /' + part + ' read and still waits for the full roster',
    async ({ app, page, send, muse, signIn, base }) => {
      await controlTime(page);
      const message = await send(muse, 'Only after the roster');
      await signIn();
      const path = '/api/v1/' + part;
      const stuck = stallFirst(app, path);
      const calls = [];
      page.on('request', (req) => calls.push(new URL(req.url()).pathname));
      const first = page.waitForRequest((req) => new URL(req.url()).pathname === path);
      await page.goto(base);
      await stuck.reached;
      await waitForAppIdle(page, await first);
      assert.ok(!calls.includes('/api/v1/team'));
      assert.ok(!calls.includes('/api/v1/browser/read'));
      const loaded = page.waitForResponse(
        (res) => new URL(res.url()).pathname === '/api/v1/team' && res.ok(),
      );
      await page.clock.fastForward(1300);
      await loaded;
      await waitForAppIdle(page);
      assert.equal(
        await page.locator('#messages .message[data-message="' + message.id + '"]').count(),
        1,
      );
      for (const route of ['me', 'channels', 'principals', 'threads', 'team']) {
        assert.equal(
          calls.filter((p) => p === '/api/v1/' + route).length,
          route === part ? 2 : 1,
          route + ' in ' + calls,
        );
      }
    },
  );

for (const kind of ['DM', 'topic'])
  browserTest(
    'an arrival during ' + kind + ' navigation catches up as soon as the first page finishes',
    async (f) => {
      const { page, send, owner, muse } = f;
      const direct = kind === 'DM';
      const root = await send(
        owner,
        'Question before navigation',
        direct ? { to: [muse.principal.id] } : {},
      );
      await startChat(f);
      const path = '/api/v1/' + (direct ? 'threads/' + root.thread_id : 'topics/' + root.id);
      const initial = (url) => url.pathname === path && url.searchParams.get('order') === 'desc';
      const requested = page.waitForRequest((req) => initial(new URL(req.url())));
      const held = await holdRequest(page, initial, { afterFetch: true });
      let reply;
      try {
        if (direct)
          await page
            .locator('#dm-list [data-action="thread"][data-id="' + root.thread_id + '"]')
            .click();
        else await topicButton(page, root).click();
        await held.requested;
        reply = await send(muse, 'An answer during navigation', {
          thread_id: root.thread_id,
          reply_to: root.id,
        });
        const snapshot = page.waitForResponse('**/api/v1/browser/changes');
        await hint(page);
        await snapshot;
        await waitForAppIdle(page, await requested);
      } finally {
        held.release();
      }
      await waitForAppIdle(page);
      await advanceToRetry(page, 20);
      const scope = direct ? '#messages' : '#topic-messages';
      assert.equal(
        await page.locator(scope + ' .message[data-message="' + reply.id + '"]').count(),
        1,
      );
    },
  );

for (const kind of ['DM', 'topic'])
  browserTest('new replies pass an outstanding older page in a ' + kind, async (f) => {
    const { page, send, owner, muse } = f;
    const direct = kind === 'DM';
    const root = await send(owner, 'Opening question', direct ? { to: [muse.principal.id] } : {});
    const destination = direct ? { thread_id: root.thread_id } : { reply_to: root.id };
    const history = direct ? [root] : [];
    for (let i = 0; i < 31; i++) history.push(await send(owner, 'Earlier ' + i, destination));
    await startChat(f, direct ? 'thread=' + root.thread_id : 'topic=' + root.id);
    const scope = direct ? '#messages' : '#topic-messages';
    const more = page.locator(direct ? '#more-messages' : '#more-replies');
    const path = '/api/v1/' + (direct ? 'threads/' + root.thread_id : 'topics/' + root.id);
    const earlier = (url) =>
      url.pathname === path &&
      url.searchParams.get('order') === 'desc' &&
      url.searchParams.get('after') !== '0';
    const first = page.waitForRequest((req) => earlier(new URL(req.url())));
    const held = await holdRequest(page, earlier, { afterFetch: true });
    try {
      await more.click();
      await held.requested;
      const reply = await send(muse, 'An answer while reading history', destination);
      history.push(reply);
      await hint(page);
      const row = page.locator(scope + ' .message[data-message="' + reply.id + '"]');
      await row.waitFor({ timeout: 5000 });
      await waitForAppIdle(page, await first);
      assert.equal(await more.isDisabled(), true);
      assert.equal(await page.locator(scope).getAttribute('aria-busy'), 'true');
    } finally {
      held.release();
    }
    await waitForAppIdle(page);
    assert.equal(await page.locator(scope).getAttribute('aria-busy'), 'false');
    assert.deepEqual(
      await page
        .locator(scope + ' .message')
        .evaluateAll((rows) => rows.map((row) => row.dataset.message)),
      history.map((message) => message.id),
    );
  });

browserTest(
  'a pending saved message lookup cannot block arrivals after switching chats',
  async ({ page, send, owner, muse, signIn, base }) => {
    await controlTime(page);
    const root = await send(owner, 'Linked Team message');
    const dm = await send(muse, 'Another conversation', { to: [owner.principal.id] });
    await signIn();
    const held = await holdRequest(page, '**/api/v1/messages/' + root.id);
    try {
      await page.goto(base + '/#thread=thr_team&message=' + root.id);
      const lookup = await held.requested;
      await waitForAppIdle(page, lookup);
      await hint(page, 'ready');
      await waitForAppIdle(page, lookup);
      await page.locator('#dm-list [data-id="' + dm.thread_id + '"]').click();
      await page.locator('#messages .message[data-message="' + dm.id + '"]').waitFor();
      await waitForAppIdle(page, lookup);
      const arrival = await send(muse, 'New answer', { thread_id: dm.thread_id });
      await hint(page);
      await page
        .locator('#messages .message[data-message="' + arrival.id + '"]')
        .waitFor({ timeout: 5000 });
    } finally {
      held.release();
    }
    await waitForAppIdle(page);
    assert.equal(new URL(page.url()).hash, '#thread=' + dm.thread_id);
    assert.equal(await page.locator('#topic-panel').isHidden(), true);
  },
);

browserTest('closing a thread keeps pending counts for the same channel', async (f) => {
  const { page, send, muse, owner } = f;
  const other = await send(owner, 'Unrelated question');
  await startChat(f);
  const root = await ask(page);
  await topicButton(page, other).click();
  await waitForAppIdle(page);
  const path = '**/api/v1/threads/thr_team/topics/status?*';
  const first = page.waitForRequest(path);
  const held = await holdRequest(page, path, { afterFetch: true });
  try {
    await send(muse, 'Here is your reply', { reply_to: root.id });
    await hint(page);
    await held.requested;
    await waitForAppIdle(page, await first);
    await page.locator('#close-topic').click();
  } finally {
    held.release();
  }
  await waitForAppIdle(page);
  assert.equal(await topicButton(page, root).locator('.reply-count-label').innerText(), '1 reply');
});

browserTest('a stream of overlapping count requests still shows new replies', async (f) => {
  const { page, send, muse } = f;
  await startChat(f);
  const root = await ask(page);
  const label = topicButton(page, root).locator('.reply-count-label');
  const path = '**/api/v1/threads/thr_team/topics/status?*';
  const first = await holdRequest(page, path, { afterFetch: true });
  let second;
  try {
    await send(muse, 'First reply', { reply_to: root.id });
    await hint(page);
    const captured = await first.requested;
    assert.equal((await captured.json()).items[0].reply_count, 1);
    second = await holdRequest(page, path);
    await send(muse, 'Next reply', { reply_to: root.id });
    await hint(page);
    const pending = await second.requested;
    first.release();
    await waitForAppIdle(page, pending);
    assert.equal(await label.innerText(), '1 reply');
  } finally {
    first.release();
    second?.release();
  }
  await waitForAppIdle(page);
  assert.equal(await label.innerText(), '2 replies');
});

browserTest('a failed card lookup retries only the newly visible card', async (f) => {
  const { page, owner } = f;
  const post = (title) =>
    f.api('/tasks', owner.access_key, {
      title,
      thread_id: f.team.id,
      requested_to: f.muse.principal.id,
      post_to_chat: {},
    });
  const first = (await post('Earlier item')).task;
  const second = (await post('Other item')).task;
  await startChat(f);
  const card = (task) => page.locator('#messages .task-card[data-task-id="' + task.id + '"]');
  await card(first).getByText(first.title, { exact: true }).waitFor();
  await card(second).getByText(second.title, { exact: true }).waitFor();
  const ids = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/v1/tasks/')) ids.push(path.split('/').pop());
  });
  // A freshly rendered card for an existing task has no data-loaded mark.
  await card(second).evaluate((element) => delete element.dataset.loaded);
  await routeOnce(page, '**/api/v1/tasks/' + second.id, (route) =>
    route.fulfill({ status: 503, json: { error: { message: 'Offline' } } }),
  );
  await hint(page);
  await card(second).getByText('Task unavailable', { exact: true }).waitFor();
  await page.clock.fastForward(2100);
  await card(second).getByText(second.title, { exact: true }).waitFor({ timeout: 5000 });
  assert.deepEqual(ids, [second.id, second.id]);
});

async function startReadyChat(f, hash = '') {
  await controlTime(f.page);
  await f.start(hash);
  await Promise.all([f.page.waitForResponse('**/api/v1/browser/changes'), hint(f.page, 'ready')]);
  await waitForAppIdle(f.page);
}
function pushHint(page, principal) {
  return page.evaluate(
    (id) =>
      navigator.serviceWorker.dispatchEvent(
        new MessageEvent('message', {
          origin: location.origin,
          data: { type: 'mailbox_changed', principal_id: id },
        }),
      ),
    principal.id,
  );
}

browserTest(
  'a push during a DM sync catches up inline and a late duplicate skips transcript work',
  async (f) => {
    const { page, owner, muse, send } = f;
    const seed = await send(owner, 'Opening question', { to: [muse.principal.id] });
    await startReadyChat(f, 'thread=' + seed.thread_id);
    const changes = '**/api/v1/browser/changes';
    const stale = await holdRequest(page, changes, { afterFetch: true });
    const paths = [];
    page.on('request', (request) => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith('/api/v1/')) paths.push(pathname.slice(7));
    });
    let reply;
    try {
      await hint(page);
      await stale.requested;
      reply = await send(muse, 'Only push arrived', {
        thread_id: seed.thread_id,
        reply_to: seed.id,
      });
      await pushHint(page, owner.principal);
    } finally {
      stale.release();
    }
    await waitForAppIdle(page);
    await page.clock.fastForward(20);
    await page
      .locator('#messages .message[data-message="' + reply.id + '"]')
      .waitFor({ timeout: 5000 });
    await waitForAppIdle(page);
    assert.ok(
      !paths.includes('/threads/' + seed.thread_id),
      'the queued check includes the transcript',
    );
    paths.length = 0;
    await Promise.all([page.waitForResponse(changes), pushHint(page, owner.principal)]);
    await waitForAppIdle(page);
    assert.deepEqual(
      paths.filter((path) => path !== '/agents/presence'),
      ['/browser/changes'],
    );
  },
);

browserTest(
  'hidden push hints wait for the foreground and ignore a different identity',
  async (f) => {
    const { page, owner, muse, send } = f;
    await startReadyChat(f);
    let reads = 0;
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/v1/browser/changes') reads++;
    });
    await pushHint(page, muse.principal);
    await waitForAppIdle(page);
    assert.equal(reads, 0);
    await visibility(page, true);
    const next = await send(muse, 'While hidden');
    await pushHint(page, owner.principal);
    await page.clock.fastForward(2500);
    await waitForAppIdle(page);
    assert.equal(reads, 0);
    await visibility(page, false);
    await page
      .locator('#messages .message[data-message="' + next.id + '"]')
      .waitFor({ timeout: 5000 });
  },
);

browserTest('busy pickup reads share one request per cursor and retry after failure', async (f) => {
  const { page, owner, muse, send } = f;
  const seed = await send(owner, 'Question', { to: [muse.principal.id] });
  await startReadyChat(f, 'thread=' + seed.thread_id);
  const isWorking = (request) => new URL(request.url()).pathname === '/api/v1/browser/working';
  const refresh = () =>
    Promise.all([page.waitForResponse('**/api/v1/browser/changes'), hint(page)]);
  let count = 0;
  page.on('request', (request) => {
    if (isWorking(request)) count++;
  });
  const first = await holdFirst(page, isWorking);
  await f.api('/messages/' + seed.id, muse.token.token);
  await refresh();
  const original = await first.reached;
  await waitForAppIdle(page, original);
  await refresh();
  await waitForAppIdle(page, original);
  // A second pickup changes the read cursor even while the first request waits.
  const second = await holdFirst(page, isWorking);
  const next = await send(owner, 'Another question', { thread_id: seed.thread_id });
  await f.api('/messages/' + next.id, muse.token.token);
  await refresh();
  const newest = await second.reached;
  await first.release(true);
  await refresh();
  await waitForAppIdle(page, newest);
  await second.release(true);
  await waitForAppIdle(page);
  assert.equal(count, 2, 'a late failure cannot clear the newer request');
  await refresh();
  await page.locator('#main-working .working-line').waitFor({ timeout: 5000 });
  assert.equal(count, 3, 'failure of the newest read leaves its cursor eligible');
});

browserTest(
  'a successful directory refresh from the previous DM does not force another one',
  async (f) => {
    const { page, owner, muse, grok, send } = f;
    const first = await send(muse, 'Only in the first DM', { to: [owner.principal.id] });
    const next = await send(grok, 'Only in the second DM', { to: [owner.principal.id] });
    const metadata = (request, thread) => {
      const url = new URL(request.url());
      return url.pathname === '/api/v1/threads/' + thread && url.searchParams.has('metadata_only');
    };
    await startChat(f, 'thread=' + first.thread_id);
    await page.locator('#messages .message[data-message="' + first.id + '"]').waitFor();
    const late = await holdFirst(page, (request) => metadata(request, first.thread_id));
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    const held = await late.reached;
    await page.locator('[data-action="thread"][data-id="' + next.thread_id + '"]').click();
    await page.locator('#messages .message[data-message="' + next.id + '"]').waitFor();
    await waitForAppIdle(page, held);
    let rereads = 0;
    page.on('request', (request) => {
      if (metadata(request, next.thread_id)) rereads++;
    });
    // Queue a seen-mark signal while the previous directory refresh is in flight.
    const snapshot = page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/v1/browser/changes',
    );
    await hint(page);
    await snapshot;
    await waitForAppIdle(page, held);
    await late.release();
    await waitForAppIdle(page);
    assert.equal(rereads, 0);
    assert.equal(await page.locator('#thread-title').innerText(), 'Grok Bot');
  },
);
