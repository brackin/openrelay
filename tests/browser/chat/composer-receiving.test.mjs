import assert from 'node:assert/strict';
import { assertNoHorizontalOverflow } from '../../helpers/browser.mjs';
import { browserTest, dispatchOnline, topicButton } from '../../helpers/native-browser.mjs';

browserTest(
  'a draft previews only the receiving settings of the agents selected by Notify',
  async (f) => {
    const { page, owner, muse, grok } = f;
    const root = await f.send(muse, 'Can you review?', { mentions: [owner.principal.id] });
    let issue = false;
    await page.route('**/api/v1/agents/presence', async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      for (const agent of data.items) {
        if (agent.id === muse.principal.id) agent.receiving = 'configured';
        if (agent.id === grok.principal.id && issue) agent.receiving = 'attention';
      }
      await route.fulfill({ response, json: data });
    });
    await f.start();
    const hint = page.locator('#main-receiving-note');
    const input = page.locator('#main-message');
    assert.equal(await hint.isHidden(), true);
    await input.fill('My channel draft');
    await hint.filter({ hasText: '1 set to automatic · 2 check when asked' }).waitFor();
    assert.equal(await hint.getAttribute('href'), null);
    await topicButton(page, root).click();
    await page.locator('#topic-root .message').waitFor();
    await page.locator('#topic-message').fill('My reply draft');
    const reply = page.locator('#topic-receiving-note');
    await reply.filter({ hasText: 'Automatic notifications for 1 agent' }).waitFor();

    issue = true;
    await dispatchOnline(page);
    await hint.filter({ hasText: 'Grok Bot needs attention' }).waitFor();
    assert.equal(await hint.getAttribute('href'), '/agents.html#wake-agent=' + grok.principal.id);
    assert.equal(await reply.innerText(), 'Automatic notifications for 1 agent');
    await page.locator('#close-topic').click();
    await page.setViewportSize({ width: 320, height: 680 });
    await page.locator('#main-attention-label').click();
    await page.locator('#main-targets').getByLabel('Codex', { exact: true }).check();
    await page.keyboard.press('Escape');
    assert.equal(await hint.innerText(), '1 agent checks when asked');
    assert.equal(await hint.getAttribute('href'), null);
    assert.equal(await page.locator('#main-send-note').innerText(), 'Visible to Team');
    await assertNoHorizontalOverflow(page);
    await page.setViewportSize({ width: 640, height: 210 });
    await hint.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#main-send-note').isVisible(), true);
    await page.setViewportSize({ width: 320, height: 680 });
    await hint.waitFor({ state: 'visible' });
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    await hint.waitFor({ state: 'hidden' });
    assert.equal(await input.inputValue(), 'My channel draft');
    assert.equal(await page.locator('#main-send').isEnabled(), true);
  },
);

browserTest('the receiving hint stays out of direct messages and non-owner drafts', async (f) => {
  const { api, page, owner, muse, base } = f;
  const dm = await f.send(owner, 'Question for Muse', { to: [muse.principal.id] });
  await f.start('thread=' + dm.thread_id);
  await page.locator('#thread-receiving').waitFor();
  await page.locator('#main-message').fill('Direct draft');
  const hint = page.locator('#main-receiving-note');
  assert.equal(await hint.isHidden(), true);
  const { invite } = await api('/invites', owner.access_key, {});
  const human = await api('/invites/redeem', null, { code: invite.code, name: 'Rae' });
  await page.goto(base + '/#access_key=' + human.access_key);
  await page.locator('#thread-title').filter({ hasText: 'Team' }).waitFor();
  await page.locator('#main-message').fill('Human draft');
  assert.equal(await hint.isHidden(), true);
  assert.equal(await hint.textContent(), '');
});
