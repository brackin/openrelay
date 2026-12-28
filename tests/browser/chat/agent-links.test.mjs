import assert from 'node:assert/strict';
import { browserTest, holdRequest, waitForAppIdle } from '../../helpers/native-browser.mjs';
import { unread } from '../../helpers/chat-browser.mjs';

function agentLink(f, agent, fields = {}) {
  return f.base + '/#' + new URLSearchParams({ dm: agent.principal.id, ...fields });
}

function chatWrites(page) {
  const writes = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST' && ['/api/v1/threads', '/api/v1/messages'].includes(path))
      writes.push(path);
  });
  return writes;
}

async function offer(f) {
  const { task } = await f.api('/tasks', f.owner.access_key, {
    title: 'Review the launch plan',
    requested_to: f.muse.principal.id,
    thread_id: f.team.id,
  });
  return task;
}

browserTest(
  'an agent link opens the owner’s DM directly, skipping Team and observed chats',
  async (f) => {
    const { page, owner, muse, grok } = f;
    const own = await f.send(owner, 'Private request', { to: [muse.principal.id] });
    await f.send(grok, 'Observed conversation', { to: [muse.principal.id] });
    await f.send(grok, 'Keep this unread');
    await f.signIn();
    const writes = chatWrites(page);
    await page.goto(agentLink(f, muse, { message: 'Ignore this', text: 'Ignore this' }));
    await page.locator('#messages').getByText('Private request', { exact: true }).waitFor();
    await waitForAppIdle(page);
    assert.equal(new URL(page.url()).hash, '#thread=' + own.thread_id);
    assert.equal(await page.inputValue('#main-message'), '');
    assert.equal(await page.isVisible('#observer-note'), false);
    assert.ok((await unread(f)).some((item) => item.thread_id === f.team.id));
    assert.deepEqual(writes, []);
  },
);

browserTest(
  'on a phone a task opens the picker first and offers an editable follow-up after confirmation',
  async (f) => {
    const { page, muse } = f;
    const task = await offer(f);
    await page.setViewportSize({ width: 390, height: 844 });
    await f.signIn();
    const writes = chatWrites(page);
    await page.goto(f.base + '/#task=' + task.id);
    await page.getByRole('link', { name: 'Message Muse', exact: true }).click();
    const picker = page.locator('#dm-person');
    await picker.waitFor();
    assert.equal(await picker.inputValue(), muse.principal.id);
    assert.equal(await picker.evaluate((node) => node === document.activeElement), true);
    assert.deepEqual(writes, []);
    await page.click('#start-dm');
    const followUp = page.locator('#first-request .starter');
    await followUp.waitFor();
    assert.equal(await page.inputValue('#main-message'), '');
    const suggestion = await followUp.innerText();
    assert.ok(suggestion.includes(task.title));
    await followUp.press('Enter');
    assert.equal(await page.inputValue('#main-message'), suggestion);
    await page.fill('#main-message', 'My edited request');
    await page.click('#open-nav');
    await page.click('#team-link');
    await page.locator('#thread-title').filter({ hasText: 'Team' }).waitFor();
    await page.fill('#main-message', 'My team draft');
    await page.goto(agentLink(f, muse, { aboutTask: task.id }));
    await page.locator('#thread-title').filter({ hasText: 'Muse' }).waitFor();
    await waitForAppIdle(page);
    assert.equal(await page.inputValue('#main-message'), 'My edited request');
    assert.equal(await followUp.count(), 0);
    assert.deepEqual(writes, ['/api/v1/threads']);
  },
);

browserTest(
  'a task cannot suggest a draft in a different DM or replace typing during a slow lookup',
  async (f) => {
    const { page, owner, muse, grok } = f;
    const task = await offer(f);
    await f.send(owner, 'To Muse', { to: [muse.principal.id] });
    await f.send(owner, 'To Grok', { to: [grok.principal.id] });
    await f.signIn();
    const fields = { aboutTask: task.id };
    await page.goto(agentLink(f, grok, fields));
    await page.locator('#messages').getByText('To Grok', { exact: true }).waitFor();
    await waitForAppIdle(page);
    assert.equal(await page.isVisible('#first-request'), false);
    const held = await holdRequest(page, '**/api/v1/tasks/' + task.id + '?compact=1');
    await page.goto(agentLink(f, muse, fields));
    await held.requested;
    await page.fill('#main-message', 'Already writing');
    held.release();
    await waitForAppIdle(page);
    assert.equal(await page.inputValue('#main-message'), 'Already writing');
    assert.equal(await page.isVisible('#first-request'), false);
  },
);

browserTest(
  'disabled, unknown and non-owner links never open the picker or someone else’s conversation',
  async (f) => {
    const { page, owner, grok, muse } = f;
    await f.send(owner, 'Past work', { to: [grok.principal.id] });
    const disabled = await page.request.patch(f.base + '/api/v1/principals/' + grok.principal.id, {
      headers: { Authorization: 'Bearer ' + owner.access_key },
      data: { active: false },
    });
    assert.equal(disabled.status(), 200);
    await f.signIn();
    const writes = chatWrites(page);
    const stayedOnTeam = async (url) => {
      await page.goto(url);
      await page.waitForURL(f.base + '/');
      await waitForAppIdle(page);
      assert.equal(await page.innerText('#thread-title'), 'Team');
      assert.equal(await page.isVisible('#new-dm-form'), false);
      assert.deepEqual(writes, []);
    };
    await stayedOnTeam(agentLink(f, grok));
    await stayedOnTeam(f.base + '/#dm=missing');
    const { invite } = await f.api('/invites', owner.access_key, {});
    const human = await f.api('/invites/redeem', null, { code: invite.code, name: 'Viewer' });
    await stayedOnTeam(agentLink(f, muse, { access_key: human.access_key }));
    assert.equal(await page.innerText('#account-name'), 'Viewer');
  },
);
