import { messagePosted, savedDrafts } from '../../helpers/chat-browser.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  browserTest,
  nativeBrowserFixture as fixture,
  waitForAppIdle,
  dispatchOnline,
  topicButton,
} from '../../helpers/native-browser.mjs';

// What the chat keeps while people move around it: drafts and recipients per reply thread, the
// reading place when earlier history loads, the conversation list cursor, a rejected send's text,
// and the distinction between browser reads and agent acknowledgments.
const savedCount = (f, content) =>
  f.app.database
    .prepare('SELECT COUNT(*) AS n FROM messages WHERE content=?')
    .get(JSON.stringify(content)).n;
async function openTopic(page, root) {
  await topicButton(page, root).click();
  await page.locator(`#topic-root .message[data-message="${root.id}"]`).waitFor();
  await waitForAppIdle(page);
}
// The first row in a pane that is at least partly in view, and its offset from the pane's top:
// the place the transcript keeps when it re-renders.
function firstInView(page, scroll, rows) {
  return page.evaluate(
    ({ scroll, rows }) => {
      const pane = document.querySelector(scroll),
        top = pane.getBoundingClientRect().top;
      const row = [...pane.querySelectorAll(rows)].find(
        (element) => element.getBoundingClientRect().bottom > top,
      );
      return { id: row.dataset.message, offset: row.getBoundingClientRect().top - top };
    },
    { scroll, rows },
  );
}

browserTest(
  'reply drafts and their recipients are kept per thread across threads, conversations and a reload',
  { timeout: 60000 },
  async ({ page, base, owner, muse, send, start }) => {
    const first = await send(muse, 'The first discussion.');
    const second = await send(muse, 'The second discussion.');
    const direct = await send(muse, 'A direct question.', {
      to: [owner.principal.id],
    });
    await start();
    await openTopic(page, first);
    await page.locator('#topic-message').fill('Draft for the first discussion.');
    await page.locator('#topic-attention-label').click();
    await page.locator(`#topic-targets input[value="${muse.principal.id}"]`).check();
    await page.locator('#topic-attention-label').click();
    assert.equal(await page.locator('#topic-attention-label').innerText(), 'Notify: Muse');
    await page.locator('#main-message').fill('Draft for Team.');
    await openTopic(page, second);
    assert.equal(await page.locator('#topic-message').inputValue(), '');
    assert.equal(await page.locator('#topic-attention-label').innerText(), 'Notify: Everyone');
    await page.locator('#topic-message').fill('Draft for the second discussion.');
    await openTopic(page, first);
    assert.equal(
      await page.locator('#topic-message').inputValue(),
      'Draft for the first discussion.',
    );
    assert.equal(await page.locator('#topic-attention-label').innerText(), 'Notify: Muse');
    assert.equal(await page.locator('#main-message').inputValue(), 'Draft for Team.');

    await page.locator(`[data-action="thread"][data-id="${direct.thread_id}"]`).click();
    await page.locator(`#messages .message[data-message="${direct.id}"]`).waitFor();
    assert.equal(await page.locator('#topic-panel').isHidden(), true);
    assert.equal(await page.locator('#main-message').inputValue(), '');
    await page.locator('#main-message').fill('Draft for Muse.');
    await page.locator('#team-link').click();
    await page.waitForFunction(
      () => document.querySelector('#main-message').value === 'Draft for Team.',
    );

    await page.goto('about:blank');
    await page.goto(base + '/#topic=' + second.id);
    await page.locator(`#topic-root .message[data-message="${second.id}"]`).waitFor();
    await waitForAppIdle(page);
    assert.equal(
      await page.locator('#topic-message').inputValue(),
      'Draft for the second discussion.',
    );
    assert.equal(await page.locator('#topic-attention-label').innerText(), 'Notify: Everyone');
    assert.equal(await page.locator('#main-message').inputValue(), 'Draft for Team.');
    await openTopic(page, first);
    assert.equal(
      await page.locator('#topic-message').inputValue(),
      'Draft for the first discussion.',
    );
    assert.equal(await page.locator('#topic-attention-label').innerText(), 'Notify: Muse');
    const drafts = await savedDrafts(page, owner);
    assert.deepEqual(drafts.get('topic:' + first.id)?.targets, [muse.principal.id]);
    assert.equal(drafts.get('thread:' + direct.thread_id)?.text, 'Draft for Muse.');
    await page.locator(`[data-action="thread"][data-id="${direct.thread_id}"]`).click();
    await page.waitForFunction(
      () => document.querySelector('#main-message').value === 'Draft for Muse.',
    );
  },
);

browserTest(
  'a rejected send drops its attempt and keeps its text and focus; an oversized message is refused locally',
  async (f) => {
    const { page, owner, team } = f;
    await f.start();
    const keys = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/v1/messages')
        keys.push(request.headers()['idempotency-key']);
    });
    await page.route(
      '**/api/v1/messages',
      (route) =>
        route.request().method() === 'POST'
          ? route.fulfill({
              status: 403,
              json: { error: { code: 'forbidden', message: 'You can no longer post here.' } },
            })
          : route.fallback(),
      { times: 1 },
    );
    const content = 'Rejected the first time.';
    await page.locator('#main-message').fill(content);
    await page.locator('#main-send').click();
    await page.locator('#main-send-error').waitFor({ state: 'visible' });
    await waitForAppIdle(page);
    assert.equal(
      await page.locator('#main-send-error').innerText(),
      'You can no longer post here.',
    );
    assert.equal(await page.locator('#main-message').inputValue(), content);
    assert.equal(await page.locator('#main-message').evaluate((input) => input.readOnly), false);
    assert.equal(await page.locator('#main-send').innerText(), 'Send');
    assert.equal(await page.locator('#main-send').isEnabled(), true);
    assert.equal(await page.locator('#messages [data-send-key]').count(), 0);
    assert.notEqual(
      await page.evaluate(() => document.activeElement.id),
      'main-message',
      'an unconfirmed send does not pull focus into the composer',
    );
    const drafts = await savedDrafts(page, owner);
    assert.equal(drafts.get('thread:' + team.id)?.text, content);
    assert.equal(drafts.get('thread:' + team.id)?.attempt, null);

    const response = page.waitForResponse(messagePosted);
    await page.locator('#main-message').press('Enter');
    const saved = (await (await response).json()).message;
    await page.locator(`#messages .message[data-message="${saved.id}"]`).waitFor();
    assert.equal(keys.length, 2);
    assert.notEqual(keys[1], keys[0], 'a rejected attempt is not retried with its key');
    assert.equal(savedCount(f, content), 1);
    assert.equal(await page.locator('#main-send-error').isHidden(), true);

    // 8,200 two-byte characters fit the textarea's character limit but not the byte limit.
    await page.locator('#main-message').fill('é'.repeat(8200));
    await page.locator('#main-message').press('Enter');
    await page.locator('#main-send-error').waitFor({ state: 'visible' });
    assert.equal(
      await page.locator('#main-send-error').innerText(),
      'This message is too long. Shorten it before sending.',
    );
    await waitForAppIdle(page);
    assert.equal(keys.length, 2, 'an oversized message is never posted');
    assert.equal(await page.locator('#main-message').inputValue(), 'é'.repeat(8200));
  },
);

browserTest(
  'loading earlier messages and replies keeps the first message in view in place',
  { timeout: 90000 },
  async ({ page, muse, grok, send, start }) => {
    const roots = [];
    for (let index = 0; index < 40; index++)
      roots.push(await send(index % 2 ? grok : muse, `Earlier root ${index}.`));
    const thread = roots.at(-1);
    for (let index = 0; index < 40; index++)
      await send(index % 2 ? grok : muse, `Earlier reply ${index}.`, {
        reply_to: thread.id,
      });
    await start();
    const panes = [
      {
        scroll: '#message-scroll',
        rows: '.topic-entry',
        more: '#more-messages',
        list: '#messages',
      },
      { scroll: '#topic-scroll', rows: '.message', more: '#more-replies', list: '#topic-messages' },
    ];
    for (const { scroll, rows, more, list } of panes) {
      if (scroll === '#topic-scroll') await openTopic(page, thread);
      // Put the earliest loaded row just under the pane's top edge.
      await page.evaluate(
        ({ scroll, list, rows }) => {
          const pane = document.querySelector(scroll),
            row = document.querySelector(`${list} ${rows}`);
          pane.scrollTop += row.getBoundingClientRect().top - pane.getBoundingClientRect().top + 6;
        },
        { scroll, list, rows },
      );
      await waitForAppIdle(page);
      const before = await firstInView(page, scroll, rows),
        count = await page.locator(`${list} ${rows}`).count();
      assert.equal(count, 30);
      // A pointer click would scroll the button into view first. The browser's own scroll
      // anchoring may hold this place too; the test pins the result, and that the page does not
      // pin an earlier page to the end. thread-layout pins the anchor restore itself.
      await page.locator(more).dispatchEvent('click');
      await page.waitForFunction(
        ({ selector, count }) => document.querySelectorAll(selector).length > count,
        { selector: `${list} ${rows}`, count },
      );
      await waitForAppIdle(page);
      const after = await firstInView(page, scroll, rows);
      assert.equal(after.id, before.id, scroll);
      assert.ok(Math.abs(after.offset - before.offset) <= 1, JSON.stringify({ before, after }));
      assert.equal(await page.locator(`${list} ${rows}`).count(), 40);
      assert.equal(await page.locator(more).isHidden(), true);
    }
  },
);

browserTest(
  'opening a thread in the browser never advances agent read markers',
  { timeout: 60000 },
  async ({ page, muse, grok, send, start }) => {
    const root = await send(muse, 'A discussion to read.');
    await send(grok, 'The first reply.', { reply_to: root.id });
    const latest = await send(muse, 'The second reply.', {
      reply_to: root.id,
    });
    const markers = [];
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (request.method() === 'POST' && path === `/api/v1/topics/${root.id}/read`)
        markers.push(request.postDataJSON());
    });
    const reply = (message) =>
      page.locator(`#topic-messages .message[data-message="${message.id}"]`);
    await start('topic=' + root.id);
    await reply(latest).waitFor();
    await dispatchOnline(page);
    await waitForAppIdle(page);
    assert.deepEqual(markers, [], 'a person never saves an agent read marker');
  },
);

test('Load more conversations follows the conversation list cursor', async (t) => {
  const f = await fixture(t),
    { page, owner, muse, grok, codex } = f;
  const directs = [];
  for (const agent of [muse, grok, codex])
    directs.push(
      await f.send(agent, 'Hello from ' + agent.principal.name, {
        to: [owner.principal.id],
      }),
    );
  // The first page of the list holds one conversation and says there are more.
  const listed = [];
  await page.route(
    (url) => url.pathname === '/api/v1/threads',
    async (route) => {
      const url = new URL(route.request().url());
      listed.push(url.searchParams.get('after'));
      if (url.searchParams.get('after') !== '0') return route.fallback();
      url.searchParams.set('limit', '1');
      await route.fulfill({ response: await route.fetch({ url: url.href }) });
    },
  );
  await f.start();
  const items = page.locator('#dm-list [data-action="thread"]');
  await page.locator('#more-threads').waitFor();
  assert.equal(await items.count(), 1);
  assert.equal(await items.getAttribute('data-id'), directs.at(-1).thread_id);
  await page.locator('#more-threads').click();
  await page.locator('#more-threads').waitFor({ state: 'hidden' });
  assert.deepEqual(
    new Set(await items.evaluateAll((buttons) => buttons.map((button) => button.dataset.id))),
    new Set(directs.map((message) => message.thread_id)),
  );
  const cursor = listed.find((after) => after !== '0');
  assert.ok(cursor, 'the second page follows the first page’s cursor');
});

browserTest('a failed sync shows its error until Retry syncs again', async ({ page, start }) => {
  await start();
  let failures = 0,
    failing = true;
  await page.route('**/api/v1/browser/changes', (route) => {
    if (!failing) return route.fallback();
    failures++;
    return route.fulfill({
      status: 503,
      json: { error: { message: 'Changes are unavailable.' } },
    });
  });
  await dispatchOnline(page);
  await page.locator('#workspace-error').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#workspace-error-text').innerText(), 'Changes are unavailable.');
  // The automatic retry backs off: 4 seconds after the first failure, then 8.
  const deadline = Date.now() + 10000;
  while (failures < 2 && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50));
  assert.equal(failures, 2);
  failing = false;
  await page.locator('#retry-refresh').click();
  await page.locator('#workspace-error').waitFor({ state: 'hidden', timeout: 4000 });
  assert.equal(await page.locator('#workspace-error-text').textContent(), '');
});

browserTest(
  'large draft collections save each keystroke and keep a committed send across a lost response and reload',
  async (f, t) => {
    const { page, owner, muse, team } = f;
    const root = await f.send(muse, 'Open topic');
    await f.start('topic=' + root.id);
    await page.evaluate((id) => {
      sessionStorage.setItem(
        'openrelay-drafts:' + id,
        JSON.stringify(
          Array.from({ length: 8 }, (_, i) => [
            'topic:parked' + i,
            { text: 'x'.repeat(12000), targets: [] },
          ]),
        ),
      );
    }, owner.principal.id);
    await page.reload();
    await page.locator('#topic-root .message').waitFor();
    const main = page.locator('#main-message');
    const reply = page.locator('#topic-message');
    const posted = Promise.withResolvers();
    const held = Promise.withResolvers();
    t.after(() => held.resolve());
    await page.route(
      '**/api/v1/messages',
      async (route) => {
        const response = await route.fetch();
        posted.resolve({ request: route.request(), status: response.status() });
        await held.promise;
        await route.abort('connectionreset');
      },
      { times: 1 },
    );
    await reply.fill('Preserve my exact reply');
    await reply.press('Enter');
    const { request: initial, status } = await posted.promise;
    assert.equal(status, 201);
    const attempt = { key: initial.headers()['idempotency-key'], data: initial.postDataJSON() };
    const topic = 'topic:' + root.id;
    assert.deepEqual((await savedDrafts(page, owner)).get(topic).attempt, attempt);
    await main.focus();
    await main.evaluate((input) => {
      const setItem = Storage.prototype.setItem;
      const writes = [];
      const counts = [];
      Storage.prototype.setItem = function (key, value) {
        setItem.call(this, key, value);
        if (this === sessionStorage) writes.push(value.length);
      };
      input.addEventListener('input', () => {
        counts.push(writes.length);
        input.dataset.writes = JSON.stringify({ counts, writes });
      });
    });
    await page.keyboard.type('abc');
    const { counts, writes } = JSON.parse(await main.getAttribute('data-writes'));
    assert.deepEqual(counts, [1, 2, 3]);
    assert.ok(writes.every((length) => length < 200));
    held.resolve();
    await page.waitForFunction(
      () => document.querySelector('#topic-send').textContent === 'Retry send',
    );
    await page.reload();
    await page.locator('#topic-root .message').waitFor();
    assert.equal(await main.inputValue(), 'abc');
    assert.equal(await reply.getAttribute('readonly'), '');
    const replay = page.waitForResponse(messagePosted);
    await reply.press('Enter');
    const response = await replay;
    assert.equal(response.request().headers()['idempotency-key'], attempt.key);
    assert.deepEqual(response.request().postDataJSON(), attempt.data);
    assert.equal((await response.json()).replayed, true);
    assert.equal(savedCount(f, attempt.data.content), 1);
    await page.waitForFunction(() => document.querySelector('#topic-message').value === '');
    const remaining = await savedDrafts(page, owner);
    assert.equal(remaining.has(topic), false);
    assert.equal(remaining.get('thread:' + team.id).text, 'abc');
    assert.equal(remaining.size, 9);
    await page.locator('#logout').click();
    await page.locator('#auth-form').waitFor();
    assert.equal(
      await page.evaluate(() =>
        Object.keys(sessionStorage).some((key) => key.startsWith('openrelay-draft')),
      ),
      false,
    );
  },
);

browserTest(
  'a changed sign-in warns visibly and keeps the original send key until the account is verified',
  async (f) => {
    const { page, owner, team } = f;
    await f.start();
    const keys = [];
    await page.route('**/api/v1/messages', async (route) => {
      const request = route.request();
      if (request.method() !== 'POST') return route.continue();
      const headers = request.headers();
      assert.equal(headers['x-openrelay-expected-principal'], owner.principal.id);
      keys.push(headers['idempotency-key']);
      // Exercise the real server refusal while leaving other reads on the original account.
      if (keys.length === 1) headers['x-openrelay-expected-principal'] = 'another_human';
      await route.continue({ headers });
    });
    const content = 'Keep this under my original account.';
    await page.locator('#main-message').fill(content);
    const first = page.waitForResponse(messagePosted);
    await page.locator('#main-send').click();
    assert.equal((await first).status(), 409);
    await waitForAppIdle(page);
    const alert = page.locator('#main-send-error');
    assert.equal(await alert.isVisible(), true);
    assert.match(await alert.innerText(), /account/i);
    const draft = (await savedDrafts(page, owner)).get('thread:' + team.id);
    assert.equal(draft.text, content);
    assert.equal(draft.attempt.key, keys[0]);
    assert.equal(savedCount(f, content), 0);
    const retry = page.waitForResponse(messagePosted);
    await page.locator('#main-send').click();
    assert.equal((await retry).status(), 201);
    assert.equal(keys.length, 2);
    assert.equal(keys[1], keys[0]);
    assert.equal(savedCount(f, content), 1);
  },
);
