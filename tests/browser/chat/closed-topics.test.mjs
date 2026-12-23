import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture, waitForAppIdle } from '../../helpers/native-browser.mjs';

// A reply from an agent, answered by status: 201 sent, 409 refused.
async function agentReply(f, root, content) {
  const response = await fetch(f.base + '/api/v1/messages', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + f.muse.token.token,
      'Content-Type': 'application/json',
      'Idempotency-Key': crypto.randomUUID(),
    },
    body: JSON.stringify({ type: 'text', content, reply_to: root.id }),
  });
  return { status: response.status, body: await response.json() };
}

test(
  'the owner closes a finished thread from its panel and can reopen it',
  { timeout: 70000 },
  async (t) => {
    const f = await nativeBrowserFixture(t);
    const { page } = f;
    const root = await f.send(f.owner.access_key, 'Can someone check the fares?', {
      thread_id: f.team.id,
      notify: 'all',
    });
    assert.equal((await agentReply(f, root, 'Done: the 9:10 is cheapest.')).status, 201);
    await f.start('thread=' + f.team.id + '&topic=' + root.id);
    const finish = page.locator('#topic-finish');
    await finish.waitFor();
    assert.equal(await finish.innerText(), 'Close as complete');
    assert.equal(await finish.locator('svg[aria-hidden="true"] circle').count(), 1);
    await finish.click();

    await page.locator('#topic-closed-note').waitFor();
    assert.equal(await page.locator('#topic-composer').isHidden(), true, 'no composer once closed');
    assert.equal(await finish.isHidden(), true);
    assert.equal(await page.locator('#topic-closed-note strong').innerText(), 'Thread complete');
    assert.equal(await page.locator('#topic-reopen').isVisible(), true);
    assert.equal(await page.locator('#topic-closed-chip').isVisible(), true);
    await page.locator(`#messages [data-message="${root.id}"] .reply-closed`).waitFor();
    const refused = await agentReply(f, root, 'One more idea');
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, 'thread_closed');

    // Closed is the server's state: it survives a reload.
    await page.reload();
    await page.locator('#workspace').waitFor({ state: 'visible' });
    await waitForAppIdle(page);
    await page.locator('#topic-closed-note').waitFor();
    await page.locator(`#messages [data-message="${root.id}"] .reply-closed`).waitFor();

    await page.locator('#topic-reopen').click();
    await page.locator('#topic-composer').waitFor();
    assert.equal(await page.locator('#topic-closed-note').isHidden(), true);
    assert.equal(await page.locator('#topic-closed-chip').isHidden(), true);
    assert.equal(await finish.isVisible(), true);
    await page
      .locator(`#messages [data-message="${root.id}"] .reply-closed`)
      .waitFor({ state: 'detached' });
    assert.equal((await agentReply(f, root, 'Back with one more')).status, 201);
  },
);
