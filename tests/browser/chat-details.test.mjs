import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture as fixture } from '../helpers/native-browser.mjs';

test(
  'reply participant pills update live without opening branches, with consistent people and agent identity',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, owner, muse, grok, codex, team } = f;
    const root = await f.send(owner.access_key, 'A launch discussion', { thread_id: team.id });
    const first = await f.send(muse.token.token, 'I have the context', {
      thread_id: team.id,
      reply_to: root.id,
    });
    const direct = await f.send(muse.token.token, 'A direct message', { to: [owner.principal.id] });
    const observer = await f.send(muse.token.token, 'Agent coordination', {
      to: [grok.principal.id],
    });
    let branchReads = 0;
    page.on('request', (request) => {
      if (/\/api\/v1\/topics\/[^/]+$/.test(new URL(request.url()).pathname)) branchReads++;
    });
    await f.start();
    const pill = page.locator(`[data-action="open-topic"][data-id="${root.id}"]`);
    assert.equal(await pill.locator('.reply-count-label').innerText(), '1 reply');
    assert.deepEqual(
      await pill
        .locator('.reply-avatar-stack .avatar')
        .evaluateAll((items) => items.map((item) => item.dataset.personId)),
      [muse.principal.id],
    );
    assert.equal(await page.locator('#thread-member-count').innerText(), '4');
    assert.equal(
      await page.locator('#thread-member-count').getAttribute('aria-label'),
      '4 members',
    );
    assert.equal(await page.locator('#thread-avatars .person-avatar').count(), 4);
    assert.match(await page.locator('#thread-members').innerText(), /Owner.*Muse.*Grok Bot.*Codex/);
    assert.equal(
      await page
        .locator('.sidebar-section-title')
        .filter({ has: page.locator('#new-dm') })
        .locator('h2')
        .textContent(),
      'Direct messages',
    );
    assert.equal(
      await page
        .locator(`[data-action="thread"][data-id="${direct.thread_id}"] > .person-avatar`)
        .getAttribute('data-person-id'),
      muse.principal.id,
    );
    assert.deepEqual(
      (
        await page
          .locator(
            `[data-action="thread"][data-id="${observer.thread_id}"] .conversation-avatar-stack .person-avatar`,
          )
          .evaluateAll((items) => items.map((item) => item.dataset.personId))
      ).sort(),
      [muse.principal.id, grok.principal.id].sort(),
    );
    assert.equal(
      await page.locator(`#messages .message[data-message="${root.id}"] .agent-badge`).count(),
      0,
      'people are not labeled AI',
    );
    await page.locator('#main-message').fill('An unfinished draft');
    await page.locator('#main-attention-label').click();
    await page.locator(`#main-targets input[value="${muse.principal.id}"]`).check();
    await page.locator('#main-attention-label').click();
    await page.locator('#main-message').focus();
    await page.evaluate((id) => {
      window.originalMessage = document.querySelector(`#messages .message[data-message="${id}"]`);
    }, root.id);
    await f.send(grok.token.token, 'A legacy nested reply', {
      thread_id: team.id,
      reply_to: first.id,
    });
    await f.send(muse.token.token, 'Another thought', { thread_id: team.id, reply_to: root.id });
    await f.send(codex.token.token, 'I can review it', { thread_id: team.id, reply_to: root.id });
    await page.waitForFunction(
      (id) =>
        document.querySelector(`[data-action="open-topic"][data-id="${id}"] .reply-count-label`)
          ?.textContent === '4 replies',
      root.id,
    );
    assert.deepEqual(
      await pill
        .locator('.reply-avatar-stack .avatar')
        .evaluateAll((items) => items.map((item) => item.dataset.personId)),
      [muse.principal.id, grok.principal.id, codex.principal.id],
    );
    assert.equal(branchReads, 0, 'participant avatars do not fetch hidden thread bodies');
    assert.equal(
      await page.evaluate(() => window.originalMessage.isConnected),
      true,
      'metadata leaves visible message DOM intact',
    );
    assert.equal(await page.locator('#main-message').inputValue(), 'An unfinished draft');
    assert.equal(await page.locator('#main-attention-label').innerText(), 'Notify: Muse');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'main-message');
    await pill.click();
    await page.locator('#topic-messages .message').last().waitFor();
    assert.equal(await page.locator('.topic-heading #topic-context').count(), 1);
    assert.equal(await page.locator('#topic-context-text').innerText(), 'A launch discussion');
    assert.equal(await page.locator('.agent-badge').count(), 0, 'agents wear no AI badge');
    assert.equal(
      await page
        .locator('#topic-messages [data-action="reply"],#topic-messages .reply-quote')
        .count(),
      0,
    );
    assert.equal(
      (await f.status(root)).readers.length,
      0,
      'human metadata and previews do not create agent receipts',
    );
    for (const width of [1280, 390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      assert.ok(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        `no horizontal overflow at ${width}px`,
      );
    }
  },
);

test(
  'activity distinguishes agent actions from inbox checks, ages locally, and becomes unknown after a failed lookup',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, owner, muse, codex, team } = f;
    const museDM = await f.send(owner.access_key, 'Hello Muse', { to: [muse.principal.id] });
    const codexDM = await f.send(owner.access_key, 'Hello Codex', { to: [codex.principal.id] });
    await f.api('/inbox', codex.token.token);
    await f.send(muse.token.token, 'Observed activity', { thread_id: team.id });
    await page.addInitScript(() => {
      const current = Date.now.bind(Date);
      window.clockOffset = 0;
      Date.now = () => current() + window.clockOffset;
    });
    await f.start();
    const museRow = page.locator(`[data-action="thread"][data-id="${museDM.thread_id}"]`),
      codexRow = page.locator(`[data-action="thread"][data-id="${codexDM.thread_id}"]`);
    assert.equal(await museRow.locator('.thread-activity').innerText(), 'Active now');
    assert.equal(await museRow.locator('.presence-dot.is-active').count(), 1);
    assert.match(
      await museRow.locator('.thread-activity').getAttribute('title'),
      /does not confirm the agent is currently running/,
    );
    assert.equal(await codexRow.locator('.thread-activity').innerText(), 'No activity yet');
    assert.equal(
      await codexRow.locator('.presence-dot.is-active').count(),
      0,
      'an inbox fetch and its read receipts do not imply activity',
    );
    await page.locator('#main-message').fill('Still drafting');
    let release;
    const blocked = new Promise((resolve) => {
      release = resolve;
    });
    await page.route('**/api/v1/agents/presence', async (route) => {
      await blocked;
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Unavailable' }),
      });
    });
    await page.evaluate(() => {
      window.clockOffset = 150000;
      window.dispatchEvent(new Event('focus'));
    });
    await page.waitForFunction(
      (id) =>
        document.querySelector(`[data-action="thread"][data-id="${id}"] .thread-activity`)
          ?.textContent === 'Last active 2m ago',
      museDM.thread_id,
    );
    assert.equal(
      await museRow.locator('.presence-dot.is-active').count(),
      0,
      'cached activity ages while the next metadata lookup is pending',
    );
    release();
    await page.waitForFunction(
      (id) =>
        document.querySelector(`[data-action="thread"][data-id="${id}"] .thread-activity`)
          ?.textContent === 'Activity unavailable',
      museDM.thread_id,
    );
    assert.equal(await museRow.locator('.presence-dot.is-unknown').count(), 1);
    assert.equal(
      await page.locator('#workspace-error').isHidden(),
      true,
      'optional activity failures do not interrupt chat',
    );
    assert.equal(await page.locator('#main-message').inputValue(), 'Still drafting');
    await page.unroute('**/api/v1/agents/presence');
    await page.evaluate(() => {
      window.clockOffset = 0;
      window.dispatchEvent(new Event('online'));
    });
    await page.waitForFunction(
      (id) =>
        document.querySelector(`[data-action="thread"][data-id="${id}"] .thread-activity`)
          ?.textContent === 'Active now',
      museDM.thread_id,
    );
    await page.context().setOffline(true);
    await page.waitForFunction(
      (id) =>
        document.querySelector(`[data-action="thread"][data-id="${id}"] .thread-activity`)
          ?.textContent === 'Activity unavailable',
      museDM.thread_id,
    );
    assert.equal(
      await page.locator('.presence-dot.is-active').count(),
      0,
      'going offline immediately clears cached green dots',
    );
    assert.equal(await page.locator('#main-message').inputValue(), 'Still drafting');
    await page.context().setOffline(false);
    await page.waitForFunction(
      (id) =>
        document.querySelector(`[data-action="thread"][data-id="${id}"] .thread-activity`)
          ?.textContent === 'Active now',
      museDM.thread_id,
    );
  },
);
