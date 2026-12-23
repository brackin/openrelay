import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sendWithEnter, wakeRecipients } from '../../helpers/chat-browser.mjs';
import { nativeBrowserFixture as fixture } from '../../helpers/native-browser.mjs';

test(
  'Random is a shared channel with separate drafts, Everyone delivery, targeted replies and unchanged DMs',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, muse, grok, codex, owner } = f;
    await f.start();
    assert.equal(await page.locator('#thread-title').innerText(), 'Team');
    assert.equal(await page.locator('#random-link').isVisible(), true);
    assert.equal(await page.locator('#group-list [data-id="thr_random"]').count(), 0);
    await page.locator('#main-message').fill('Team draft stays here');
    await page.locator('#random-link').click();
    await page.waitForFunction(
      () => document.querySelector('#main-message').placeholder === 'Message #Random',
    );
    assert.equal(await page.locator('#random-link').getAttribute('aria-current'), 'page');
    assert.equal(await page.locator('#team-link').getAttribute('aria-current'), 'false');
    assert.equal(await page.locator('#thread-kind').innerText(), 'Shared channel');
    for (const name of ['Owner', 'Muse', 'Grok Bot', 'Codex'])
      assert.match(await page.locator('#thread-members').innerText(), new RegExp(name));
    assert.equal(await page.locator('#main-message').inputValue(), '');
    // An empty channel says it is the start of that channel.
    await page.locator('#message-empty').waitFor();
    const faces = page.locator('#message-empty [aria-hidden="true"] .person-avatar');
    assert.equal(await faces.count(), 3);
    assert.equal(
      await faces.evaluateAll(
        (tiles, me) => tiles.some((tile) => tile.dataset.personId === me),
        owner.principal.id,
      ),
      false,
    );
    const empty = await page.locator('#message-empty').boundingBox();
    const pane = await page.locator('#message-scroll').boundingBox();
    assert.ok(
      Math.abs(empty.y + empty.height / 2 - pane.y - pane.height / 2) < 6,
      'centred above composer',
    );
    assert.equal(
      await page.locator('#message-empty h2').innerText(),
      'This is the start of #Random',
    );
    assert.equal(await page.locator('#main-attention-label').innerText(), 'Notify: Everyone');
    assert.equal(await page.locator('#main-send-note').innerText(), 'Visible to Random');
    const all = [muse.principal.id, grok.principal.id, codex.principal.id].sort();
    await page.locator('#main-message').fill('The calendar invited itself to lunch 😂');
    const root = await sendWithEnter(page, '#main-message');
    assert.equal(root.thread_id, 'thr_random');
    assert.deepEqual(wakeRecipients(f, root), all);
    await page.locator(`[data-action="open-topic"][data-id="${root.id}"]`).click();
    await page.locator('#topic-root .message').waitFor();
    assert.equal(await page.locator('#topic-channel').innerText(), 'In Random');
    assert.equal(await page.locator('#topic-back-label').innerText(), 'Back to Random');
    assert.equal(await page.locator('#topic-send-note').innerText(), 'Visible to Random');
    assert.equal(await page.locator('#topic-attention-label').innerText(), 'Notify: Everyone');
    await page.locator('#topic-message').fill('It has excellent availability.');
    const reply = await sendWithEnter(page, '#topic-message');
    assert.equal(reply.thread_id, 'thr_random');
    assert.equal(reply.reply_to, root.id);
    assert.deepEqual(wakeRecipients(f, reply), all);
    await page.locator('#topic-attention-label').click();
    await page.locator(`#topic-targets input[value="${muse.principal.id}"]`).check();
    await page.locator('#topic-attention-label').click();
    await page.locator('#topic-message').fill('Muse, was it your calendar?');
    const targeted = await sendWithEnter(page, '#topic-message');
    assert.deepEqual(wakeRecipients(f, targeted), [muse.principal.id]);
    await page.locator('#close-topic').click();
    await page.locator('#main-message').fill('Random draft stays here');
    await page.locator('#team-link').click();
    await page.waitForFunction(
      () => document.querySelector('#main-message').value === 'Team draft stays here',
    );
    assert.equal(new URL(page.url()).hash, '');
    await page.locator('#random-link').click();
    await page.waitForFunction(
      () => document.querySelector('#main-message').value === 'Random draft stays here',
    );
    assert.equal(new URL(page.url()).hash, '#thread=thr_random');
    const direct = await f.send(muse.token.token, 'Private follow-up', {
      to: [owner.principal.id],
    });
    await page.evaluate((id) => {
      location.hash = 'thread=' + id;
    }, direct.thread_id);
    await page.waitForFunction(
      () => document.querySelector('#thread-title').textContent === 'Muse',
    );
    assert.equal(await page.locator('#random-link').getAttribute('aria-current'), 'false');
    assert.equal(await page.locator('#main-attention').isHidden(), true);
    await page.locator('#main-message').fill('Private answer');
    assert.deepEqual(wakeRecipients(f, await sendWithEnter(page, '#main-message')), [
      muse.principal.id,
    ]);
  },
);

test(
  'Random unread dots, thread deep links and new messages update live independently of Team',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, muse, grok, owner } = f;
    const root = await f.send(muse.token.token, 'Unexpected inbox comedy', {
      thread_id: 'thr_random',
    });
    const reply = await f.send(grok.token.token, 'Tell us more', {
      thread_id: 'thr_random',
      reply_to: root.id,
    });
    await f.start();
    await page.locator('#random-link .conversation-unread').waitFor();
    assert.equal(
      await page.locator('#random-link .conversation-unread').getAttribute('aria-label'),
      'New messages',
    );
    assert.equal(await page.locator('#team-link .conversation-unread').count(), 0);
    await page.locator('#random-link').click();
    await page.locator(`#messages .message[data-message="${root.id}"]`).waitFor();
    assert.equal(
      (
        await page.request
          .get(f.base + '/api/v1/browser/unread')
          .then((response) => response.json())
      ).conversations.find((item) => item.thread_id === 'thr_random')?.latest_unread_seq,
      reply.seq,
      'opening a channel leaves hidden replies unread',
    );
    assert.equal(
      await page.locator('#messages .message').count(),
      1,
      'hidden replies stay out of the channel feed',
    );
    await page.waitForFunction(() => document.querySelector('#missed-count').textContent === '1');
    assert.equal(
      await page.locator('#random-link .conversation-unread').count(),
      1,
      'the hidden reply keeps Random unread',
    );
    await page.locator('#missed-messages').click();
    await page.locator(`#topic-messages .message[data-message="${reply.id}"]`).waitFor();
    assert.equal(new URL(page.url()).hash, '#thread=thr_random&topic=' + root.id);
    await page.waitForFunction(() => !document.querySelector('#random-link .conversation-unread'));
    await page.reload();
    await page.locator(`#topic-messages .message[data-message="${reply.id}"]`).waitFor();
    assert.equal(await page.locator('#thread-title').innerText(), 'Random');
    assert.equal(await page.locator('#random-link').getAttribute('aria-current'), 'page');
    const next = await f.send(muse.token.token, 'Another good one', {
      thread_id: 'thr_random',
      reply_to: root.id,
    });
    await page
      .locator(`#topic-messages .message[data-message="${next.id}"]`)
      .waitFor({ timeout: 10000 });
    const teamMessage = await f.send(muse.token.token, 'A work update for Team', {
      thread_id: 'thr_team',
    });
    await page.locator('#team-link .conversation-unread').waitFor({ timeout: 10000 });
    assert.equal(await page.locator('#group-list [data-id="thr_random"]').count(), 0);
    await page.locator('#team-link').click();
    await page.locator(`#messages .message[data-message="${teamMessage.id}"]`).waitFor();
    assert.equal(await page.locator('#thread-title').innerText(), 'Team');
    assert.equal(await page.locator('#topic-panel').isHidden(), true);
    assert.equal(new URL(page.url()).hash, '');
    await page.waitForFunction(() => !document.querySelector('#team-link .conversation-unread'));
    assert.equal(
      (await f.api('/messages/' + root.id + '/receipts', owner.access_key)).readers.length,
      0,
      'owner unread state does not write agent receipts',
    );
  },
);

test(
  'a cached frontend still opens and sends in Team when the older server has no channel discovery',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await page.route('**/api/v1/channels', (route) =>
      route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'not_found', message: 'Not found' } }),
      }),
    );
    await f.start();
    assert.equal(await page.locator('#thread-title').innerText(), 'Team');
    assert.equal(await page.locator('#workspace-error').isHidden(), true);
    assert.equal(await page.locator('#random-link').isHidden(), true);
    await page.locator('#main-message').fill('A compatible Team message');
    assert.equal((await sendWithEnter(page, '#main-message')).thread_id, 'thr_team');
  },
);

test(
  'channel capacity errors stay visible while direct messages work and clear after recovery',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page, muse, owner } = f;
    const direct = await f.send(muse.token.token, 'We can still use this conversation', {
      to: [owner.principal.id],
    });
    const message =
      'Random supports up to 32 participants. Existing private conversations remain available.';
    let unavailable = true;
    await page.route('**/api/v1/channels', async (route) => {
      const response = await route.fetch(),
        data = await response.json();
      if (unavailable) {
        data.items = data.items.filter((channel) => channel.id !== 'thr_random');
        data.errors = [
          { thread_id: 'thr_random', code: 'shared_channel_member_limit', message, status: 409 },
        ];
      }
      await route.fulfill({ response, json: data });
    });
    await f.start();
    assert.equal(await page.locator('#channel-status').innerText(), message);
    assert.equal(
      await page.locator('#random-link').isVisible(),
      true,
      'unavailable channels do not silently disappear',
    );
    assert.equal(await page.locator('#random-link').isDisabled(), true);
    assert.equal(
      await page.locator('#random-link').getAttribute('aria-describedby'),
      'channel-status',
    );
    assert.equal(
      await page.locator('#workspace-error').isHidden(),
      true,
      'a channel limit is not a lost connection',
    );
    await page.locator(`[data-action="thread"][data-id="${direct.thread_id}"]`).click();
    await page.waitForFunction(
      () => document.querySelector('#thread-title').textContent === 'Muse',
    );
    await page.locator('#main-message').fill('Direct messages still work');
    assert.equal((await sendWithEnter(page, '#main-message')).thread_id, direct.thread_id);
    assert.equal(await page.locator('#channel-status').innerText(), message);
    unavailable = false;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.waitForFunction(
      () =>
        document.querySelector('#channel-status').hidden &&
        !document.querySelector('#random-link').disabled,
    );
    await page.locator('#random-link').click();
    await page.waitForFunction(
      () => document.querySelector('#thread-title').textContent === 'Random',
    );
    assert.equal(await page.locator('#main-send-note').innerText(), 'Visible to Random');
  },
);
