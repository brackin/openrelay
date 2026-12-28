import { seedProjectChannel } from '../../helpers/project-channel.mjs';
import assert from 'node:assert/strict';
import { sendWithEnter, wakeRecipients } from '../../helpers/chat-browser.mjs';
import { browserTest, dispatchOnline, topicButton } from '../../helpers/native-browser.mjs';

browserTest(
  'a custom channel has separate drafts, Everyone delivery, targeted replies and unchanged DMs',
  async (f) => {
    seedProjectChannel(f.app.database);
    const { page, muse, grok, codex, owner } = f;
    await f.start();
    assert.equal(await page.locator('#thread-title').innerText(), 'Team');
    assert.equal(
      await page.locator('#custom-channels [data-id="thr_channel_projects"]').isVisible(),
      true,
    );
    assert.equal(await page.locator('#group-list [data-id="thr_channel_projects"]').count(), 0);
    await page.locator('#main-message').fill('Team draft stays here');
    await page.locator('#custom-channels [data-id="thr_channel_projects"]').click();
    await page.waitForFunction(
      () => document.querySelector('#main-message').placeholder === 'Message #Projects',
    );
    assert.equal(
      await page
        .locator('#custom-channels [data-id="thr_channel_projects"]')
        .getAttribute('aria-current'),
      'page',
    );
    assert.equal(await page.locator('#team-link').getAttribute('aria-current'), 'false');
    assert.equal(await page.locator('#team-link .draft-label').innerText(), 'Draft');
    assert.equal(await page.locator('#thread-kind').innerText(), 'Channel');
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
      'This is the start of #Projects',
    );
    assert.equal(await page.locator('#main-attention-label').innerText(), 'Notify: Everyone');
    assert.equal(await page.locator('#main-send-note').innerText(), 'Visible to workspace');
    const all = [muse.principal.id, grok.principal.id, codex.principal.id].sort();
    await page.locator('#main-message').fill('The calendar invited itself to lunch 😂');
    const root = await sendWithEnter(page, '#main-message');
    assert.equal(root.thread_id, 'thr_channel_projects');
    assert.deepEqual(wakeRecipients(f, root), all);
    await topicButton(page, root).click();
    await page.locator('#topic-root .message').waitFor();
    assert.equal(await page.locator('#topic-channel').innerText(), 'In Projects');
    assert.equal(await page.locator('#topic-back-label').innerText(), 'Back to Projects');
    assert.equal(await page.locator('#topic-send-note').innerText(), 'Visible to workspace');
    assert.equal(await page.locator('#topic-attention-label').innerText(), 'Notify: Everyone');
    await page.locator('#topic-message').fill('It has excellent availability.');
    const reply = await sendWithEnter(page, '#topic-message');
    assert.equal(reply.thread_id, 'thr_channel_projects');
    assert.equal(reply.reply_to, root.id);
    assert.deepEqual(wakeRecipients(f, reply), all);
    await page.locator('#topic-attention-label').click();
    await page.locator(`#topic-targets input[value="${muse.principal.id}"]`).check();
    await page.locator('#topic-attention-label').click();
    await page.locator('#topic-message').fill('Muse, was it your calendar?');
    const targeted = await sendWithEnter(page, '#topic-message');
    assert.deepEqual(wakeRecipients(f, targeted), [muse.principal.id]);
    await page.locator('#close-topic').click();
    await page.locator('#main-message').fill('Projects draft stays here');
    await page.locator('#team-link').click();
    await page.waitForFunction(
      () => document.querySelector('#main-message').value === 'Team draft stays here',
    );
    assert.equal(await page.locator('#team-link .draft-label').count(), 0);
    assert.equal(await page.locator('#custom-channels .draft-label').innerText(), 'Draft');
    assert.equal(new URL(page.url()).hash, '');
    await page.locator('#custom-channels [data-id="thr_channel_projects"]').click();
    await page.waitForFunction(
      () => document.querySelector('#main-message').value === 'Projects draft stays here',
    );
    assert.equal(await page.locator('#custom-channels .draft-label').count(), 0);
    assert.equal(new URL(page.url()).hash, '#thread=thr_channel_projects');
    const direct = await f.send(muse, 'Private follow-up', {
      to: [owner.principal.id],
    });
    await page.evaluate((id) => {
      location.hash = 'thread=' + id;
    }, direct.thread_id);
    await page.waitForFunction(
      () => document.querySelector('#thread-title').textContent === 'Muse',
    );
    assert.equal(
      await page
        .locator('#custom-channels [data-id="thr_channel_projects"]')
        .getAttribute('aria-current'),
      'false',
    );
    assert.equal(await page.locator('#main-attention').isHidden(), true);
    await page.locator('#main-message').fill('Private answer');
    assert.deepEqual(wakeRecipients(f, await sendWithEnter(page, '#main-message')), [
      muse.principal.id,
    ]);
  },
);

browserTest(
  'Projects unread dots, thread deep links and new messages update live independently of Team',
  async (f) => {
    seedProjectChannel(f.app.database);
    const { page, muse, grok, owner } = f;
    const root = await f.send(muse, 'Unexpected inbox comedy', {
      thread_id: 'thr_channel_projects',
    });
    const reply = await f.send(grok, 'Tell us more', {
      thread_id: 'thr_channel_projects',
      reply_to: root.id,
    });
    await f.start();
    await page
      .locator('#custom-channels [data-id="thr_channel_projects"] .conversation-unread')
      .waitFor();
    assert.equal(
      await page
        .locator('#custom-channels [data-id="thr_channel_projects"] .conversation-unread')
        .getAttribute('aria-label'),
      'New messages',
    );
    assert.equal(await page.locator('#team-link .conversation-unread').count(), 0);
    await page.locator('#custom-channels [data-id="thr_channel_projects"]').click();
    await page.locator(`#messages .message[data-message="${root.id}"]`).waitFor();
    assert.equal(
      (
        await page.request
          .get(f.base + '/api/v1/browser/unread')
          .then((response) => response.json())
      ).conversations.find((item) => item.thread_id === 'thr_channel_projects')?.latest_unread_seq,
      reply.seq,
      'opening a channel leaves hidden replies unread',
    );
    assert.equal(
      await page.locator('#messages .message').count(),
      1,
      'hidden replies stay out of the channel feed',
    );
    await page
      .locator('#missed-messages[aria-label*="1 unread message across chats"]')
      .waitFor({ state: 'attached' });
    assert.equal(
      await page
        .locator('#custom-channels [data-id="thr_channel_projects"] .conversation-unread')
        .count(),
      1,
      'the hidden reply keeps Projects unread',
    );
    await page.locator('#inbox-link').click();
    await page.locator('#missed-messages').click();
    await page.locator(`#topic-messages .message[data-message="${reply.id}"]`).waitFor();
    assert.equal(new URL(page.url()).hash, '#thread=thr_channel_projects&topic=' + root.id);
    await page.waitForFunction(
      () =>
        !document.querySelector(
          '#custom-channels [data-id="thr_channel_projects"] .conversation-unread',
        ),
    );
    await page.reload();
    await page.locator(`#topic-messages .message[data-message="${reply.id}"]`).waitFor();
    assert.equal(await page.locator('#thread-title').innerText(), 'Projects');
    assert.equal(
      await page
        .locator('#custom-channels [data-id="thr_channel_projects"]')
        .getAttribute('aria-current'),
      'page',
    );
    const next = await f.send(muse, 'Another good one', {
      thread_id: 'thr_channel_projects',
      reply_to: root.id,
    });
    await page
      .locator(`#topic-messages .message[data-message="${next.id}"]`)
      .waitFor({ timeout: 10000 });
    const teamMessage = await f.send(muse, 'A work update for Team');
    await page.locator('#team-link .conversation-unread').waitFor({ timeout: 10000 });
    assert.equal(await page.locator('#group-list [data-id="thr_channel_projects"]').count(), 0);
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

browserTest(
  'channel capacity errors stay visible while direct messages work and clear after recovery',
  { timeout: 30000 },
  async ({ page, muse, owner, send, start }) => {
    const direct = await send(muse, 'We can still use this conversation', {
      to: [owner.principal.id],
    });
    const message =
      'Team supports up to 32 participants. Existing private conversations remain available.';
    let unavailable = true;
    await page.route('**/api/v1/channels', async (route) => {
      const response = await route.fetch(),
        data = await response.json();
      if (unavailable) {
        data.items = data.items.filter((channel) => channel.id !== 'thr_team');
        data.errors = [{ thread_id: 'thr_team', code: 'team_member_limit', message, status: 409 }];
      }
      await route.fulfill({ response, json: data });
    });
    await start();
    assert.equal(await page.locator('#channel-status').innerText(), message);
    assert.equal(
      await page.locator('#team-link').isVisible(),
      true,
      'unavailable channels do not silently disappear',
    );
    assert.equal(await page.locator('#team-link').isDisabled(), true);
    assert.equal(
      await page.locator('#team-link').getAttribute('aria-describedby'),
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
    await dispatchOnline(page);
    await page.waitForFunction(
      () =>
        document.querySelector('#channel-status').hidden &&
        !document.querySelector('#team-link').disabled,
    );
    await page.locator('#team-link').click();
    await page.waitForFunction(
      () => document.querySelector('#thread-title').textContent === 'Team',
    );
    assert.equal(await page.locator('#main-send-note').innerText(), 'Visible to Team');
  },
);
