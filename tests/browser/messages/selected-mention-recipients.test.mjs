import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture } from '../../helpers/native-browser.mjs';

test(
  'a selected recipient from an older client arrives live and notifies only that person',
  { timeout: 45000 },
  async (t) => {
    const f = await nativeBrowserFixture(t),
      { page } = f;
    const root = await f.send(f.owner.access_key, 'Who can check this?', { thread_id: f.team.id });
    await f.start('thread=' + f.team.id + '&topic=' + root.id);
    // This is the request existing --mention CLI commands send: selected IDs,
    // with no display metadata or browser composer involvement.
    const message = await f.send(f.grok.token.token, '@Muse, can you check with @Codex?', {
      thread_id: f.team.id,
      reply_to: root.id,
      mentions: [f.muse.principal.id],
    });
    const row = page.locator(`#topic-messages .message[data-message="${message.id}"]`);
    await row.waitFor();
    assert.equal(
      await row.locator('.message-text').innerText(),
      '@Muse, can you check with @Codex?',
    );
    assert.deepEqual(
      f.app.database
        .prepare('SELECT recipient_id FROM deliveries WHERE message_seq=?')
        .all(message.seq)
        .map((item) => item.recipient_id),
      [f.muse.principal.id],
    );
  },
);

test(
  'reply labels distinguish selected recipients from names in the text and respect broadcast overrides',
  { timeout: 45000 },
  async (t) => {
    const f = await nativeBrowserFixture(t);
    const { page, owner, muse, grok, team } = f;
    const root = await f.send(owner.access_key, 'Discussion', { thread_id: team.id });
    const post = (content, extra = {}) =>
      f.send(grok.token.token, content, {
        thread_id: team.id,
        reply_to: root.id,
        mentions: [muse.principal.id],
        ...extra,
      });
    const plain = await post('Please review');
    const ref = await post('@Codex and @Owner are on this project');
    const broadcast = await post('@Muse and @Owner can you check?', { notify: 'all' });
    const row = (m) => page.locator('#topic-messages [data-message="' + m.id + '"]');
    await f.start('thread=' + team.id + '&topic=' + root.id);
    await row(broadcast).waitFor();
    assert.equal(await row(plain).locator('.message-notified').innerText(), 'Notified Muse');
    assert.equal(await row(ref).locator('.message-notified').innerText(), 'Notified Muse');
    assert.equal(await row(ref).locator('[data-reference="true"]').count(), 2);
    assert.equal(await row(ref).locator('.is-me').count(), 0);
    assert.equal(
      await row(broadcast).locator('.message-notified').innerText(),
      'Notified everyone',
    );
    assert.equal(await row(broadcast).locator('.message-mention.is-me').count(), 1);
    await page.setViewportSize({ width: 375, height: 710 });
    await row(plain).locator('.message-notified').waitFor();
    await row(broadcast).locator('.message-notified').waitFor();
    assert.equal(await row(ref).locator('.message-notified').isVisible(), false);
    await page.locator('#topic-message').fill('\u200B\u200d ');
    assert.equal(await page.locator('#topic-send').isDisabled(), true);
    await page.locator('#topic-message').fill('👩🏽‍💻');
    assert.equal(await page.locator('#topic-send').isDisabled(), false);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
  },
);
