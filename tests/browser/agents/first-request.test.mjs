import assert from 'node:assert/strict';
import { browserTest, waitForAppIdle } from '../../helpers/native-browser.mjs';
import { testMessage } from '../../../web/settings/agent-handoff.js';

async function setupReply(f, { sender = f.owner, content = testMessage } = {}) {
  const agent = f.muse;
  const root = await f.send(sender, content, { to: [agent.principal.id] });
  const { message } = await f.api('/messages', agent.token.token, {
    type: 'text',
    content: 'Received.',
    reply_to: root.id,
  });
  const params = new URLSearchParams({
    thread: root.thread_id,
    message: root.id,
    replyFrom: agent.principal.id,
  });
  const saved = f.base + '/#' + params;
  return { saved, setup: saved + '&firstRequest=1', reply: message.id };
}

async function openReply(page, url, id) {
  await page.goto(url);
  await page.waitForFunction(
    (expected) => document.activeElement?.dataset.message === expected,
    id,
  );
  await waitForAppIdle(page);
}

browserTest(
  'on a phone, the setup reply and all three editable drafts fit above the message box',
  async (f) => {
    const { page } = f;
    const { setup, reply } = await setupReply(f);
    await page.setViewportSize({ width: 390, height: 844 });
    await f.signIn();
    let sends = 0;
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/v1/messages')
        sends++;
    });
    await openReply(page, setup, reply);
    const starters = page.locator('#first-request .starter');
    const input = page.locator('#main-message');
    assert.deepEqual(await starters.allTextContents(), [
      'What are you working on, and what do you need from me?',
      'Suggest three useful things you could do next, then wait for my choice.',
      'Do this and report back here: ',
    ]);
    const visible = await page.evaluate(() => {
      const pane = document.querySelector('#message-scroll').getBoundingClientRect();
      const reply = document.activeElement.getBoundingClientRect();
      const group = document.querySelector('#first-request');
      const composer = document.querySelector('.composer-surface').getBoundingClientRect();
      return (
        reply.top >= pane.top &&
        reply.bottom <= pane.bottom + 1 &&
        group.scrollHeight === group.clientHeight &&
        group.scrollWidth === group.clientWidth &&
        group.getBoundingClientRect().top >= reply.bottom &&
        composer.bottom <= innerHeight
      );
    });
    assert.ok(visible);
    await starters.last().press('Enter');
    const prompt = 'Do this and report back here: ';
    assert.equal(await input.inputValue(), prompt);
    assert.deepEqual(
      await input.evaluate((box) => [
        document.activeElement === box,
        box.selectionStart,
        box.selectionEnd,
      ]),
      [true, prompt.length, prompt.length],
    );
    assert.equal(await page.isVisible('#first-request'), false);
    await page.keyboard.type('draft a plan');
    assert.equal(await page.isEnabled('#main-send'), true);
    await page.reload();
    await input.waitFor();
    await waitForAppIdle(page);
    assert.equal(await input.inputValue(), prompt + 'draft a plan');
    assert.equal(sends, 0);
  },
);

browserTest(
  'a saved test link keeps exact reply focus and setup never replaces an existing draft',
  async (f) => {
    const { page } = f;
    const { saved, setup, reply } = await setupReply(f);
    await f.signIn();
    await openReply(page, saved, reply);
    assert.equal(await page.isVisible('#first-request'), false);
    await page.fill('#main-message', 'Already writing');
    await page.reload();
    await waitForAppIdle(page);
    await openReply(page, setup, reply);
    assert.equal(await page.inputValue('#main-message'), 'Already writing');
    assert.equal(await page.isVisible('#first-request'), false);
  },
);

for (const action of ['typing', 'dismissing', 'switching chats']) {
  browserTest(`${action} retires setup suggestions even after reopening the link`, async (f) => {
    const { page } = f;
    const { setup, reply } = await setupReply(f);
    await f.signIn();
    await openReply(page, setup, reply);
    await page.locator('#first-request').waitFor();
    if (action === 'typing') {
      await page.fill('#main-message', 'Write my own');
      await page.fill('#main-message', '');
    } else if (action === 'dismissing') {
      await page.getByRole('button', { name: 'Dismiss suggestions' }).click();
    } else await page.click('#team-link');
    assert.equal(await page.isVisible('#first-request'), false);
    await page.reload();
    await waitForAppIdle(page);
    await openReply(page, setup, reply);
    assert.equal(await page.isVisible('#first-request'), false);
    assert.equal(await page.inputValue('#main-message'), '');
  });
}

browserTest(
  'a setup flag alone cannot offer drafts for an observed DM or an unrelated reply',
  async (f) => {
    const { page } = f;
    const observed = await setupReply(f, { sender: f.grok });
    const conversation = await setupReply(f, { content: 'Unrelated request' });
    const verified = await setupReply(f);
    await f.signIn();
    await openReply(page, observed.setup, observed.reply);
    assert.equal(await page.isVisible('#observer-note'), true);
    assert.equal(await page.isVisible('#first-request'), false);
    await openReply(page, conversation.setup, conversation.reply);
    assert.equal(await page.isVisible('#first-request'), false);
    await openReply(page, verified.setup, verified.reply);
    assert.equal(await page.isVisible('#first-request'), true);
  },
);
