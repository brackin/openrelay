import assert from 'node:assert/strict';
import { assertNoHorizontalOverflow } from '../../helpers/browser.mjs';
import {
  browserTest,
  dispatchOnline,
  topicButton,
  waitForAppIdle,
} from '../../helpers/native-browser.mjs';

browserTest(
  'only notification problems for selected agents add a warning while typing',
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
    await page
      .locator('#main-target-' + muse.principal.id + '-meta')
      .filter({ hasText: 'Notified automatically' })
      .waitFor({ state: 'attached' });
    assert.equal(await hint.textContent(), '');
    assert.ok(await hint.isHidden());
    assert.equal(await hint.getAttribute('href'), null);
    await topicButton(page, root).click();
    await page.locator('#topic-root .message').waitFor();
    await page.locator('#topic-message').fill('My reply draft');
    const reply = page.locator('#topic-receiving-note');
    assert.ok(await reply.isHidden());
    assert.equal(await reply.textContent(), '');

    issue = true;
    await dispatchOnline(page);
    await hint.filter({ hasText: 'Grok Bot needs attention' }).waitFor();
    assert.equal(await hint.getAttribute('href'), '/agents.html#wake-agent=' + grok.principal.id);
    assert.ok(await reply.isHidden());
    await page.locator('#close-topic').click();
    await page.setViewportSize({ width: 320, height: 680 });
    await page.locator('#main-attention-label').click();
    await page.locator('#main-targets').getByLabel('Codex', { exact: true }).check();
    await page.keyboard.press('Escape');
    assert.ok(await hint.isHidden());
    assert.equal(await hint.textContent(), '');
    assert.equal(await hint.getAttribute('href'), null);
    await page.locator('#main-attention-label').click();
    await page.locator('#main-targets').getByLabel('Grok Bot', { exact: true }).check();
    await page.keyboard.press('Escape');
    await hint.filter({ hasText: 'Grok Bot needs attention' }).waitFor();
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
  const direct = await f.send(muse, 'Ready for review', { to: [human.principal.id] });
  await page.goto(base + '/#access_key=' + human.access_key);
  await page.locator('#thread-title').filter({ hasText: 'Team' }).waitFor();
  const row = page.locator(`#dm-list [data-id="${direct.thread_id}"]`);
  await row.waitFor();
  await waitForAppIdle(page);
  assert.equal(await row.locator('.presence-dot').count(), 0);
  assert.equal(await row.locator('.thread-activity').textContent(), 'Active now');
  assert.match(await row.locator('.person-avatar').getAttribute('title'), /Last active on Relay/);
  await page.locator('#main-message').fill('Human draft');
  assert.equal(await hint.isHidden(), true);
  assert.equal(await hint.textContent(), '');
});
