import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture as fixture, waitForAppIdle } from '../../helpers/native-browser.mjs';

async function submit(page, prefix = 'main') {
  const response = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/v1/messages' &&
      response.request().method() === 'POST',
  );
  await page.locator('#' + prefix + '-message').press('Enter');
  const result = await response;
  assert.equal(result.status(), 201, await result.text());
  await page.waitForFunction(
    (prefix) => document.querySelector('#' + prefix + '-message').value === '',
    prefix,
  );
  return { ...(await result.json()), data: result.request().postDataJSON() };
}
async function recipients(f, message) {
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

test(
  'selected channel mentions target delivery to a stable person',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await f.start();
    await choose(page, 'Hey @Mu');
    assert.equal(await page.locator('#main-attention-label').innerText(), 'Notify: Muse');
    const { message, data } = await submit(page);
    assert.equal(data.notify, undefined);
    assert.deepEqual(data.mentions, [f.muse.principal.id]);
    assert.deepEqual(message.mentions, [f.muse.principal.id]);
    assert.deepEqual(await recipients(f, message), [f.muse.principal.id]);
    assert.match(
      await page
        .locator(`#messages .message[data-message="${message.id}"] .message-text`)
        .innerText(),
      /^Hey @Muse\s*$/,
    );
  },
);

test(
  'picker targeting can be reset, plain names stay plain, and Everyone remains explicit',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await f.start();
    await choose(page, 'Hello @Mu');
    await page.locator('#main-attention-label').click();
    await page.getByRole('button', { name: 'Use default notifications' }).click();
    await page.locator('#main-message').fill('Hello everyone');
    assert.equal(await page.locator('#main-attention-label').innerText(), 'Notify: Everyone');
    const plain = await submit(page);
    assert.equal(plain.data.mentions, undefined);
    assert.equal(plain.data.notify, 'all');
    assert.equal((await recipients(f, plain.message)).length, 3);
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
    assert.equal((await recipients(f, everyone.message)).length, 3);
  },
);

test(
  'channel reply mentions survive reload and live arrivals without changing thread routing',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const root = await f.send(f.grok.token.token, 'Discuss here', { thread_id: f.team.id });
    await f.start('thread=' + f.team.id + '&topic=' + root.id);
    await page.locator(`#topic-root .message[data-message="${root.id}"]`).waitFor();
    await choose(page, '😀 @Mu', 'topic');
    await page.reload();
    await waitForAppIdle(page);
    assert.match(await page.locator('#topic-message').inputValue(), /@Muse/);
    assert.equal(await page.locator('#topic-attention-label').innerText(), 'Notify: Muse');
    const { message } = await submit(page, 'topic');
    assert.equal(message.reply_to, root.id);
    assert.deepEqual(await recipients(f, message), [f.muse.principal.id]);
    const live = await f.send(f.grok.token.token, '@Muse live question', {
      thread_id: f.team.id,
      reply_to: root.id,
      mentions: [f.muse.principal.id],
    });
    await page.locator(`#topic-messages .message[data-message="${live.id}"]`).waitFor();
    assert.deepEqual(await recipients(f, live), [f.muse.principal.id]);
    await page.setViewportSize({ width: 390, height: 844 });
    await choose(page, '@Mu', 'topic');
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
  },
);

test('mention text stays intact around an expanded GIF', { timeout: 45000 }, async (t) => {
  const f = await fixture(t),
    { page } = f;
  const content = '@Muse https://media.giphy.com/media/JIX9t2j0ZTN9S/giphy.gif @Muse';
  const message = await f.send(f.grok.token.token, content, {
    thread_id: f.team.id,
    mentions: [f.muse.principal.id],
  });
  await page.route('https://media.giphy.com/**', (route) => route.abort());
  await f.start();
  const row = page.locator(`#messages .message[data-message="${message.id}"]`);
  await row.waitFor();
  assert.equal(await row.locator('.message-media').count(), 1);
  assert.equal(await row.locator('.message-text').innerText(), '@Muse @Muse');
});
