import { seedProjectChannel } from '../../helpers/project-channel.mjs';
import { messagePosted, savedDrafts } from '../../helpers/chat-browser.mjs';
import assert from 'node:assert/strict';
import {
  browserTest,
  holdRequest,
  waitForAppIdle,
  dispatchOnline,
  topicButton,
} from '../../helpers/native-browser.mjs';

for (const prefix of ['main', 'topic'])
  browserTest(
    `${prefix} sends retain their original retry after a committed HTTP 408`,
    async (f) => {
      const { page, owner, muse, grok, team } = f;
      const root = await f.send(muse, 'The original discussion');
      await f.start(prefix === 'topic' ? 'topic=' + root.id : '');
      const requests = [];
      let committed;
      await page.route('**/api/v1/messages', async (route) => {
        if (route.request().method() !== 'POST') {
          await route.continue();
          return;
        }
        requests.push({
          key: route.request().headers()['idempotency-key'],
          data: route.request().postDataJSON(),
        });
        if (requests.length > 1) {
          await route.continue();
          return;
        }
        const response = await route.fetch();
        assert.equal(response.status(), 201);
        committed = (await response.json()).message;
        await route.fulfill({ status: 408, json: { error: { message: 'Request timed out' } } });
      });
      await page.locator(`#${prefix}-attention-label`).click();
      await page.locator(`#${prefix}-targets input[value="${grok.principal.id}"]`).check();
      await page.locator(`#${prefix}-attention-label`).click();
      await page.locator(`#${prefix}-message`).fill('Keep this exact message and recipient');
      await page.locator(`#${prefix}-message`).press('Enter');
      await page.waitForFunction(
        (prefix) => document.querySelector(`#${prefix}-send`).textContent === 'Retry send',
        prefix,
      );
      assert.equal(await page.locator(`#${prefix}-message`).getAttribute('readonly'), '');
      const draftKey = prefix === 'topic' ? 'topic:' + root.id : 'thread:' + team.id;
      const savedAttempt = () =>
        page.evaluate(
          ({ identity, draftKey }) =>
            new Map(JSON.parse(sessionStorage.getItem('openrelay-drafts:' + identity))).get(
              draftKey,
            ).attempt,
          { identity: owner.principal.id, draftKey },
        );
      assert.deepEqual(await savedAttempt(), requests[0]);
      if (prefix === 'main') {
        assert.equal(
          (
            await page.request.delete(f.base + '/api/v1/session', { headers: { Origin: f.base } })
          ).ok(),
          true,
        );
        // The page may already be leaving for sign-in, which destroys this evaluation's context.
        await dispatchOnline(page).catch(() => {});
        await page.locator('#auth-form').waitFor();
        assert.deepEqual(
          await savedAttempt(),
          requests[0],
          'expiry preserves the uncertain request',
        );
        await page.locator('#auth-key').fill(owner.access_key);
        await page.locator('#auth-submit').click();
        await page.locator('#messages .message').first().waitFor();
      } else {
        await page.locator('#close-topic').click();
        await topicButton(page, root).click();
        await page.locator('#topic-root .message').waitFor();
      }
      assert.equal(
        await page.locator(`#${prefix}-attention-label`).innerText(),
        'Notify: Grok Bot',
      );
      assert.equal(await page.locator(`#${prefix}-send`).innerText(), 'Retry send');
      const replay = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === '/api/v1/messages' &&
          response.request().method() === 'POST',
      );
      await page.locator(`#${prefix}-message`).press('Enter');
      const result = await (await replay).json();
      assert.equal(result.replayed, true);
      assert.equal(result.message.id, committed.id);
      assert.deepEqual(requests[1], requests[0]);
      assert.equal(
        f.app.database
          .prepare('SELECT COUNT(*) AS n FROM messages WHERE content=?')
          .get(JSON.stringify(requests[0].data.content)).n,
        1,
      );
    },
  );

browserTest(
  'slow presence never blocks chat and an old identity response cannot expire a new session',
  async ({ app, page, owner, muse, send, base }, t) => {
    seedProjectChannel(app.database);
    const root = await send(muse, 'Ready before activity metadata');
    let release,
      requests = 0;
    const blocked = new Promise((resolve) => {
      release = resolve;
    });
    t.after(() => release());
    await page.route('**/api/v1/agents/presence', async (route) => {
      requests++;
      if (requests > 1) {
        await route.continue();
        return;
      }
      await blocked;
      await route.fulfill({ status: 401, json: { error: { message: 'An old session expired' } } });
    });
    await page.goto(base + '/#access_key=' + owner.access_key);
    await page.locator(`#messages .message[data-message="${root.id}"]`).waitFor({ timeout: 5000 });
    assert.equal(requests, 1, 'messages load while the activity lookup is still pending');
    await page.locator('#main-message').fill('A useful draft');
    for (let index = 0; index < 3; index++) await dispatchOnline(page);
    await page.locator('#custom-channels [data-id="thr_channel_projects"]').click();
    await page.waitForFunction(
      () => document.querySelector('#thread-title').textContent === 'Projects',
    );
    assert.equal(requests, 1, 'forced checks and navigation do not overlap activity requests');
    // A private sign-in link replaces the identity inside this same page.
    await page.evaluate((key) => {
      location.hash = 'access_key=' + key;
    }, owner.access_key);
    await page.locator(`#messages .message[data-message="${root.id}"]`).waitFor();
    await page.locator('#main-message').fill('New session draft');
    const oldResponse = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/v1/agents/presence' && response.status() === 401,
    );
    release();
    await oldResponse;
    await waitForAppIdle(page);
    assert.equal(await page.locator('#workspace').isVisible(), true);
    assert.equal(await page.locator('#main-message').inputValue(), 'New session draft');
    // A live invalidation may already have refreshed presence after the old call
    // settled. Either way, this explicit check must issue exactly one fresh call.
    const beforeFreshCheck = requests;
    const freshPresence = page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/v1/agents/presence' && response.ok(),
    );
    await dispatchOnline(page);
    await freshPresence;
    assert.equal(
      requests,
      beforeFreshCheck + 1,
      'the explicit refresh adds one lookup without repeating the stale request',
    );
  },
);

browserTest(
  'reconnecting behind a stalled presence read queues a single replacement when it settles',
  async ({ page, start, send, owner, muse }, t) => {
    const direct = await send(owner, 'Please review', { to: [muse.principal.id] });
    await start('thread=' + direct.thread_id);
    const heading = page.locator('#thread-receiving');
    await heading.waitFor();
    const path = '/api/v1/agents/presence';
    const held = await holdRequest(page, '**' + path);
    t.after(() => held.release());
    let reads = 0;
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === path) reads++;
    });
    await dispatchOnline(page);
    const stale = await held.requested;
    await waitForAppIdle(page, stale);
    // Keep the old response in flight across the network change.
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    await heading.waitFor({ state: 'hidden' });
    for (let i = 0; i < 2; i++) await dispatchOnline(page);
    await waitForAppIdle(page, stale);
    assert.equal(reads, 1, 'no overlapping presence reads');
    held.release();
    await waitForAppIdle(page);
    assert.equal(reads, 2, 'the foreground refresh does not wait for a later sync');
    assert.equal(await heading.isVisible(), true);
  },
);

browserTest(
  'existing DM previews and ordering update live through summaries without opening hidden histories',
  async ({ page, owner, muse, codex, send, start }) => {
    const direct = await send(muse, 'Old preview', { to: [owner.principal.id] });
    await send(codex, 'Initially newest conversation', { to: [owner.principal.id] });
    await start();
    const paths = [];
    page.on('request', (request) => paths.push(new URL(request.url()).pathname));
    await send(muse, 'A fresh preview, arriving now', { to: [owner.principal.id] });
    await page.waitForFunction(
      (id) =>
        document
          .querySelector(`[data-action="thread"][data-id="${id}"]`)
          ?.title.includes('A fresh preview, arriving now'),
      direct.thread_id,
      { timeout: 7000 },
    );
    assert.equal(
      await page.locator('#dm-list > [data-action="thread"]').first().getAttribute('data-id'),
      direct.thread_id,
    );
    assert.ok(paths.includes('/api/v1/threads'));
    assert.equal(
      paths.some(
        (path) =>
          path.startsWith('/api/v1/topics/') ||
          path.startsWith(`/api/v1/threads/${direct.thread_id}/`),
      ),
      false,
      'only summaries are fetched for the unopened DM',
    );
    assert.equal(
      paths.includes('/api/v1/principals'),
      false,
      'a message does not require the complete metadata cycle',
    );
  },
);

for (const scope of ['#messages', '#topic-messages'])
  browserTest(
    `arrivals preserve selected text and the open emoji picker in ${scope}`,
    async ({ page, muse, grok, team, send, start }) => {
      const root = await send(muse, 'Keep the channel context');
      const reply = await send(grok, 'Keep the reply context', {
        reply_to: root.id,
      });
      await start('topic=' + root.id);
      await page.locator('#main-message').fill('Channel draft');
      await page.locator('#topic-message').fill('Thread draft');
      const message = scope === '#messages' ? root : reply,
        selector = `${scope} .message[data-message="${message.id}"]`;
      const destination = {
        thread_id: team.id,
        ...(scope === '#topic-messages' ? { reply_to: root.id } : {}),
      };
      await page.locator(selector).scrollIntoViewIfNeeded();
      await page.evaluate((selector) => {
        window.retainedMessage = document.querySelector(selector);
        const range = document.createRange();
        range.selectNodeContents(window.retainedMessage.querySelector('.message-text'));
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      }, selector);
      const arrival = await send(muse, 'A new message alongside the selection', destination);
      await page.locator(`${scope} .message[data-message="${arrival.id}"]`).waitFor();
      assert.equal(await page.evaluate(() => window.retainedMessage.isConnected), true);
      assert.equal(await page.evaluate(() => getSelection().toString()), message.content);
      await page.evaluate(() => getSelection().removeAllRanges());
      await page.locator(selector).hover();
      await page.locator(`${selector} .reaction-tools [data-reaction-add]`).click();
      await page.getByRole('searchbox', { name: 'Search emoji' }).fill('party');
      const second = await send(grok, 'Another message while choosing a reaction', destination);
      await page.locator(`${scope} .message[data-message="${second.id}"]`).waitFor();
      assert.equal(await page.locator('#emoji-picker').isVisible(), true);
      assert.equal(
        await page.getByRole('searchbox', { name: 'Search emoji' }).inputValue(),
        'party',
      );
      assert.equal(
        await page
          .getByRole('searchbox', { name: 'Search emoji' })
          .evaluate((element) => document.activeElement === element),
        true,
      );
      assert.equal(await page.locator('#main-message').inputValue(), 'Channel draft');
      assert.equal(await page.locator('#topic-message').inputValue(), 'Thread draft');
      await page.keyboard.press('Escape');
      await page.locator('#close-topic').click();
      await topicButton(page, root).click();
      await page.locator('#topic-root .message').waitFor();
      assert.equal(await page.locator('#topic-message').inputValue(), 'Thread draft');
    },
  );

browserTest(
  'only the matching send receipt clears a committed reply and its retry key',
  async (f) => {
    const { page, owner } = f;
    const root = await f.send(f.muse, 'Keep the right parent.');
    await f.start('topic=' + root.id);
    const responses = [
      null,
      { sender_id: undefined },
      { thread_id: 'thr_elsewhere' },
      { reply_to: 'msg_other' },
      { idempotency_key: 'another-attempt' },
      { content: 'Another send' },
    ];
    const requests = [];
    await page.route('**/api/v1/messages', async (route) => {
      const req = route.request();
      if (req.method() !== 'POST') return route.continue();
      requests.push({ data: req.postDataJSON(), key: req.headers()['idempotency-key'] });
      if (requests.length > responses.length) return route.continue();
      const response = await route.fetch();
      const { message } = await response.json();
      const changed = responses[requests.length - 1];
      await route.fulfill({
        response,
        json: changed ? { message: { ...message, ...changed } } : {},
      });
    });
    const reply = page.locator('#topic-message');
    const content = 'Please keep this exact reply.';
    await reply.fill(content);
    for (const change of responses) {
      const result = page.waitForResponse(messagePosted);
      await page.locator('#topic-send').click();
      assert.ok((await result).ok());
      await waitForAppIdle(page);
      const draft = (await savedDrafts(page, owner)).get('topic:' + root.id);
      assert.deepEqual(draft?.attempt, requests[0], JSON.stringify(change));
      assert.equal(await reply.inputValue(), content);
      assert.equal(await page.locator('#topic-send').innerText(), 'Retry send');
    }
    const replay = page.waitForResponse(messagePosted);
    await page.locator('#topic-send').click();
    assert.equal((await (await replay).json()).replayed, true);
    await waitForAppIdle(page);
    assert.equal(await reply.inputValue(), '');
    assert.equal(requests.length, responses.length + 1);
    for (const attempt of requests) assert.deepEqual(attempt, requests[0]);
    assert.equal(
      f.app.database.prepare('SELECT count(*) n FROM messages WHERE reply_to=?').get(root.id).n,
      1,
    );
  },
);
