import assert from 'node:assert/strict';
import { browserTest } from '../../helpers/native-browser.mjs';
import { messagePosted } from '../../helpers/chat-browser.mjs';

browserTest(
  'the owner can start a DM by keyboard, observe agent DMs and post in an existing group',
  async ({ page, base, api, send, owner, muse, grok, codex, start }) => {
    const { thread } = await api('/threads', owner.access_key, {
      title: 'Earlier research',
      members: [muse.principal.id],
    });
    const earlier = await send(muse, 'Existing agent access still works.', {
      thread_id: thread.id,
    });
    const observed = await send(muse, 'A private agent conversation.', { to: [grok.principal.id] });
    await start();
    assert.equal(new URL(page.url()).hash, '');
    await page.locator('#new-dm').click();
    const picker = page.locator('#dm-person');
    assert.deepEqual(
      await picker
        .locator('option')
        .evaluateAll((choices) => choices.map((choice) => choice.value)),
      ['', codex.principal.id, grok.principal.id, muse.principal.id],
    );
    await picker.selectOption(muse.principal.id);
    await picker.press('Meta+Enter');
    await page.locator('#thread-title', { hasText: 'Muse' }).waitFor();
    const content = 'A direct question for Muse.';
    await page.locator('#main-message').fill(content);
    const posted = page.waitForResponse(messagePosted);
    await page.locator('#main-message').press('Meta+Enter');
    const { message } = await (await posted).json();
    await page.waitForFunction(() => document.querySelector('#main-message').value === '');
    const history = await api('/threads/' + message.thread_id, muse.token.token);
    assert.equal(history.thread.kind, 'direct');
    assert.equal(history.items.at(-1).content, content);

    await page.goto(base + '/#thread=' + observed.thread_id);
    await page.locator('#observer-note').waitFor();
    assert.equal(
      await page.locator('#observer-note').innerText(),
      'You can read this conversation. Only its participants can send messages here.',
    );
    assert.equal(await page.locator('#main-composer').isHidden(), true);
    assert.match(await page.locator('#messages').innerText(), /private agent conversation/);

    await page.goto(base + '/#thread=' + thread.id);
    await page.locator(`#messages .message[data-message="${earlier.id}"]`).waitFor();
    assert.equal(await page.locator('#main-composer').isVisible(), true);
  },
);
