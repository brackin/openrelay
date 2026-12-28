import assert from 'node:assert/strict';
import { messagePosted } from '../../helpers/chat-browser.mjs';
import { browserTest, waitForAppIdle } from '../../helpers/native-browser.mjs';
import { assertNoHorizontalOverflow } from '../../helpers/browser.mjs';

async function submit(page, prefix = 'main') {
  const response = page.waitForResponse(messagePosted);
  await page.locator('#' + prefix + '-message').press('Enter');
  const result = await response;
  assert.equal(result.status(), 201, await result.text());
  await page.waitForFunction(
    (prefix) => document.querySelector('#' + prefix + '-message').value === '',
    prefix,
  );
  return { ...(await result.json()), data: result.request().postDataJSON() };
}
function recipients(f, message) {
  return f.app.database
    .prepare('SELECT recipient_id FROM deliveries WHERE message_seq=? ORDER BY recipient_id')
    .all(message.seq)
    .map((row) => row.recipient_id);
}
async function choose(page, text, prefix = 'main') {
  const input = page.locator('#' + prefix + '-message');
  await input.fill(text);
  await page.getByRole('option', { name: /Muse/ }).waitFor();
  await input.press('Enter');
  assert.match(await input.inputValue(), /@Muse/);
}

browserTest('selected channel mentions target delivery to a stable person', async (f) => {
  const { page } = f;
  await f.start();
  await choose(page, 'Hey @Mu');
  assert.equal(await page.locator('#main-attention-label').innerText(), 'Notify: Muse');
  const { message, data } = await submit(page);
  assert.equal(data.notify, undefined);
  assert.deepEqual(data.mentions, [f.muse.principal.id]);
  assert.deepEqual(message.mentions, [f.muse.principal.id]);
  assert.deepEqual(recipients(f, message), [f.muse.principal.id]);
  assert.match(
    await page
      .locator(`#messages .message[data-message="${message.id}"] .message-text`)
      .innerText(),
    /^Hey @Muse\s*$/,
  );
});

browserTest(
  'picker targeting can be reset, plain names stay plain, and Everyone remains explicit',
  async (f) => {
    const { page } = f;
    await f.start();
    await choose(page, 'Hello @Mu');
    await page.locator('#main-attention-label').click();
    await page.getByRole('button', { name: 'Use default notifications' }).click();
    await page.locator('#main-message').fill('Hello everyone');
    assert.equal(await page.locator('#main-attention-label').innerText(), 'Notify: Everyone');
    const plain = await submit(page);
    assert.equal(plain.data.mentions, undefined);
    assert.equal(plain.data.notify, 'all');
    assert.equal(recipients(f, plain.message).length, 3);
    await page.locator('#main-message').fill('Pasted @Muse');
    await page.locator('#main-message').press('Escape');
    const pasted = await submit(page);
    assert.equal(pasted.data.mentions, undefined);
    assert.equal(pasted.data.notify, 'all');
    await choose(page, 'Ask @Mu');
    await page.locator('#main-attention-label').click();
    await page.locator('#main-targets input[value="all"]').check();
    const everyone = await submit(page);
    assert.equal(everyone.data.notify, 'all');
    assert.equal(recipients(f, everyone.message).length, 3);
  },
);

browserTest(
  'channel reply mentions survive reload and live arrivals without changing thread routing',
  async (f) => {
    const { page } = f;
    const root = await f.send(f.grok, 'Discuss here');
    await f.start('thread=' + f.team.id + '&topic=' + root.id);
    await page.locator(`#topic-root .message[data-message="${root.id}"]`).waitFor();
    await choose(page, '😀 @Mu', 'topic');
    await page.reload();
    await waitForAppIdle(page);
    assert.match(await page.locator('#topic-message').inputValue(), /@Muse/);
    assert.equal(await page.locator('#topic-attention-label').innerText(), 'Notify: Muse');
    const { message } = await submit(page, 'topic');
    assert.equal(message.reply_to, root.id);
    assert.deepEqual(recipients(f, message), [f.muse.principal.id]);
    // Older clients send selected IDs without composer metadata. Text alone never routes.
    const live = await f.send(f.grok, '@Muse, can you check with @Codex?', {
      reply_to: root.id,
      mentions: [f.muse.principal.id],
    });
    const received = page.locator(`#topic-messages .message[data-message="${live.id}"]`);
    assert.equal(await received.locator('.message-text').innerText(), live.content);
    assert.deepEqual(recipients(f, live), [f.muse.principal.id]);
    await page.setViewportSize({ width: 390, height: 844 });
    await choose(page, '@Mu', 'topic');
    await assertNoHorizontalOverflow(page);
  },
);

browserTest(
  'reply labels distinguish selected recipients from names in the text and respect broadcast overrides',
  async ({ page, owner, muse, grok, team, send, start }) => {
    const root = await send(owner, 'Discussion');
    const post = (content, extra = {}) =>
      send(grok, content, {
        reply_to: root.id,
        mentions: [muse.principal.id],
        ...extra,
      });
    const plain = await post('Please review');
    const ref = await post('@Codex and @Owner are on this project');
    const broadcast = await post('@Muse and @Owner can you check?', { notify: 'all' });
    const row = (m) => page.locator('#topic-messages [data-message="' + m.id + '"]');
    await start('thread=' + team.id + '&topic=' + root.id);
    await row(broadcast).waitFor();
    assert.equal(await row(plain).locator('.message-notified').innerText(), 'To Muse');
    assert.equal(await row(ref).locator('.message-notified').innerText(), 'To Muse');
    assert.equal(await row(broadcast).locator('.message-notified').innerText(), 'To everyone');
    await page.setViewportSize({ width: 375, height: 710 });
    await row(plain).locator('.message-notified').waitFor();
    await row(broadcast).locator('.message-notified').waitFor();
    assert.equal(await row(ref).locator('.message-notified').isVisible(), false);
    await page.locator('#topic-message').fill('\u200B\u200d ');
    assert.equal(await page.locator('#topic-send').isDisabled(), true);
    await page.locator('#topic-message').fill('👩🏽‍💻');
    assert.equal(await page.locator('#topic-send').isDisabled(), false);
    await assertNoHorizontalOverflow(page);
  },
);
