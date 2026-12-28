import assert from 'node:assert/strict';
import { holdFirst, sendWithEnter } from '../../helpers/chat-browser.mjs';
import {
  browserTest,
  routeOnce,
  topicButton,
  waitForAppIdle,
} from '../../helpers/native-browser.mjs';

browserTest(
  'the sidebar and reply button lead back to a draft without publishing a preview',
  async (f) => {
    const { page, owner, muse } = f;
    const root = await f.send(muse, 'Quarterly notes');
    const direct = await f.send(owner, 'Plan a review', { to: [muse.principal.id] });
    const dm = page.locator(`#dm-list [data-id="${direct.thread_id}"]`),
      team = page.locator('#team-link'),
      reply = topicButton(page, root);
    await f.start();
    await reply.click();
    await page.locator('#topic-root .message').waitFor();
    await page.locator('#topic-message').fill('Private reply draft');
    await page.locator('#close-topic').click();
    assert.equal(await reply.locator('.draft-label').innerText(), 'Draft');
    assert.equal(await reply.getAttribute('data-tip'), null);
    assert.equal(await reply.locator('.thread-link-icon').count(), 1);
    await dm.click();
    assert.equal(await team.locator('.draft-label').innerText(), 'Draft');
    await page.locator('#main-message').fill('Private DM draft');
    await page.locator('#inbox-link').click();
    await dm.locator('.draft-label').waitFor();
    assert.equal(await dm.getAttribute('title'), 'Plan a review');
    await page.reload();
    await team.locator('.draft-label').waitFor();
    assert.equal(await dm.locator('.draft-label').innerText(), 'Draft');
    assert.doesNotMatch(await page.locator('#sidebar').innerHTML(), /Private (reply|DM) draft/);

    await team.click();
    await reply.locator('.draft-label').waitFor();
    await reply.click();
    await page.locator('#topic-root .message').waitFor();
    assert.equal(await page.locator('#topic-message').inputValue(), 'Private reply draft');
    await page.locator('#topic-message').fill('  ');
    await page.locator('#close-topic').click();
    assert.equal(await reply.locator('.draft-label').count(), 0);
    assert.equal(await reply.getAttribute('data-tip'), 'Reply in thread');
    assert.equal(await reply.locator('.reply-icon').count(), 1);
    await dm.click();
    assert.equal(await page.locator('#main-message').inputValue(), 'Private DM draft');
    assert.equal(await page.locator('#sidebar .draft-label').count(), 0);
    await page.locator('#main-send:enabled').waitFor();
    await sendWithEnter(page, '#main-message');
    await team.click();
    assert.equal(await dm.locator('.draft-label').count(), 0);
  },
);

browserTest('a late send failure changes the badge and a retry clears it', async (f) => {
  const { page } = f;
  const team = page.locator('#team-link'),
    marker = team.locator('.draft-label'),
    input = page.locator('#main-message');
  await f.start();
  await input.fill('Check the figures');
  const attempt = await holdFirst(page, (request) => request.url().endsWith('/api/v1/messages'));
  await page.locator('#main-send').click();
  await attempt.reached;
  await page.locator('#inbox-link').click();
  assert.equal(await marker.count(), 0, 'an in-flight request is not a failed send');
  await attempt.release(true);
  assert.equal(await marker.innerText(), 'Unconfirmed');
  await team.click();
  await page.locator('#main-send[data-state="retry"]:enabled').waitFor();
  await sendWithEnter(page, '#main-message');
  await page.locator('#inbox-link').click();
  assert.equal(await marker.count(), 0);

  await team.click();
  await routeOnce(page, '**/api/v1/messages', (route) =>
    route.fulfill({ status: 400, json: { error: { message: 'Please revise' } } }),
  );
  await input.fill('Check the totals');
  await page.locator('#main-send').click();
  await page.locator('#main-send-error').waitFor();
  await page.locator('#inbox-link').click();
  assert.equal(await marker.innerText(), 'Not sent');
  await team.click();
  await input.fill('Check the revised totals');
  await page.locator('#inbox-link').click();
  assert.equal(await marker.innerText(), 'Draft');
});

browserTest(
  'editing the latest message updates the phone preview without reloading the chat',
  async (f) => {
    const { page, owner, muse } = f;
    const last = await f.send(owner, 'Before revision', { to: [muse.principal.id] });
    await f.start('thread=' + last.thread_id);
    const row = page.locator(`#messages .message[data-message="${last.id}"]`);
    await row.hover();
    await row.locator('.message-edit-desktop').click();
    const field = row.locator('.message-editor-field');
    await field.fill('After revision');
    await field.press('Enter');
    await row.locator('.message-edited').waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('#open-nav').click();
    const chat = page.locator(`#dm-list [data-id="${last.thread_id}"]`);
    await chat.locator('.thread-preview').waitFor();
    assert.equal(await chat.locator('.thread-preview').innerText(), 'After revision');
    assert.doesNotMatch(await chat.innerHTML(), /Before revision/);
  },
);

browserTest('an invited person gets activity details without a receiving ring', async (f) => {
  const { api, page, owner, muse } = f;
  const { invite } = await api('/invites', owner.access_key, {});
  const guest = await api('/invites/redeem', null, { name: 'Dana', code: invite.code });
  const direct = await f.send(muse, 'Ready for review', { to: [guest.principal.id] });
  await page.goto(f.base + '/#access_key=' + guest.access_key);
  const row = page.locator(`#dm-list [data-id="${direct.thread_id}"]`);
  await row.waitFor();
  await waitForAppIdle(page);
  assert.equal(await row.locator('.presence-dot').count(), 0);
  assert.equal(await row.locator('.thread-activity').textContent(), 'Active now');
  assert.match(await row.locator('.person-avatar').getAttribute('title'), /Last active on Relay/);
});
