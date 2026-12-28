import assert from 'node:assert/strict';
import { feed, open, row } from '../../helpers/inbox.mjs';
import {
  browserTest,
  holdRequest,
  trackRequests,
  waitForAppIdle,
} from '../../helpers/native-browser.mjs';

// An agent asks the owner about a topic, or clears its question, as an agent would over HTTP.
async function question(f, agent, root, text) {
  const response = await fetch(f.base + '/api/v1/topics/' + root.id + '/owner-question', {
    method: text === undefined ? 'DELETE' : 'PUT',
    headers: { Authorization: 'Bearer ' + agent.token.token, 'Content-Type': 'application/json' },
    ...(text === undefined ? {} : { body: JSON.stringify({ question: text }) }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

browserTest(
  'the owner sees what is waiting on them, opens the thread and resolves it, live',
  { timeout: 90000 },
  async (f) => {
    const { page } = f;
    const hotels = await f.send(f.owner, 'Which hotel for the offsite?', {
      notify: 'all',
    });
    const budget = await f.send(f.owner, 'What budget should we plan for?', {
      notify: 'all',
    });
    await question(f, f.muse, hotels, 'Book the Hilton or the Marriott?');
    await f.start();

    const link = page.locator('#waiting-link'),
      count = page.locator('#waiting-count');
    const inbox = page.locator('#inbox-link');
    await page.locator('#inbox-link[data-open-questions]').waitFor();
    assert.equal(await page.locator('#sidebar #waiting-link').count(), 0);
    assert.equal(
      await page.locator('#inbox-count').isHidden(),
      true,
      'questions are separate from unread messages',
    );
    await inbox.click();
    await link.waitFor();
    assert.equal(await link.locator('span').first().innerText(), 'Needs you');
    assert.equal(await count.innerText(), '1');
    await link.click();
    await page.locator('#waiting-panel').waitFor();
    assert.equal(await inbox.getAttribute('aria-current'), 'page');
    assert.equal(await link.getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('.inbox-mark').isVisible(), false);
    assert.equal(await page.locator('#inbox-panel [aria-pressed=true]').count(), 1);
    assert.match(page.url(), /#view=waiting$/);
    const row = page.locator(`#waiting-panel [data-owner-question="${hotels.id}"]`);
    await row.waitFor();
    assert.equal(await row.locator('strong').innerText(), 'Muse');
    assert.equal(await row.locator('.waiting-context').innerText(), 'Team');
    assert.equal(
      await row.locator('.waiting-question').innerText(),
      'Book the Hilton or the Marriott?',
    );
    assert.equal(await row.locator('.waiting-excerpt').innerText(), 'Which hotel for the offsite?');
    assert.match(await row.locator('time').innerText(), /just now|m ago/);

    // A new question arrives while the list is open.
    await question(f, f.grok, budget, 'Is $2k enough?');
    await page.locator(`#waiting-panel [data-owner-question="${budget.id}"]`).waitFor();
    await page.waitForFunction(() => document.querySelector('#waiting-count')?.textContent === '2');
    assert.equal(
      await page
        .locator('#waiting-panel .waiting-item')
        .first()
        .getAttribute('data-owner-question'),
      budget.id,
      'newest first',
    );

    // Choosing one opens its thread, with the question at the top.
    await row.locator('.waiting-item-open').click();
    await page.locator('#topic-panel').waitFor();
    await waitForAppIdle(page);
    const banner = page.locator('#topic-question');
    await banner.waitFor();
    assert.equal(await banner.locator('.owner-question-label').innerText(), 'Muse asked you');
    assert.equal(
      await banner.locator('.owner-question-text').innerText(),
      'Book the Hilton or the Marriott?',
    );
    assert.equal(
      await page.locator('#topic-context-text').innerText(),
      'Which hotel for the offsite?',
    );
    assert.equal(await page.locator('#conversation-question').isHidden(), true);

    // Replying does not resolve it; Resolve does, everywhere at once.
    await page.locator('#topic-message').fill('Thinking about it');
    await page.locator('#topic-send').click();
    await page.locator('#topic-messages .message').first().waitFor();
    await waitForAppIdle(page);
    assert.equal(await banner.isVisible(), true);
    await banner.locator('button').click();
    await banner.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.querySelector('#waiting-count')?.textContent === '1');

    // An agent asking about the open thread shows the banner without a reload.
    await question(f, f.muse, hotels, 'Hilton then?');
    await banner.waitFor();
    assert.equal(await banner.locator('.owner-question-text').innerText(), 'Hilton then?');
    await question(f, f.muse, hotels);
    await banner.waitFor({ state: 'hidden' });

    // The other question goes when Grok clears it; the count and entry go quiet.
    await question(f, f.grok, budget);
    await page.locator('#inbox-link[data-open-questions]').waitFor({ state: 'detached' });
    await inbox.click();
    await count.waitFor({ state: 'hidden' });
    await link.click();
    await page.locator('#waiting-empty').waitFor();
    assert.equal(await page.locator('#waiting-empty h2').innerText(), 'No open questions');
  },
);

browserTest('Inbox previews live owner questions separately from unread messages', async (f) => {
  const { page } = f;
  const root = await f.send(f.owner, 'Friday launch');
  await f.start();
  await open(page);
  const preview = page.locator('#waiting-preview');
  assert.equal(await preview.isHidden(), true);
  await question(f, f.muse, root, 'Ready for Friday?');
  await preview.getByText('Ready for Friday?').waitFor();
  assert.equal(await preview.locator('strong').innerText(), 'Muse asked you');
  await page.locator('.inbox-empty').getByText('No unread messages').waitFor();

  const direct = await f.send(f.grok, 'Draft announcement', { to: [f.owner.principal.id] });
  await row(page, direct).waitFor();
  await preview.locator('.waiting-resolve').focus();
  await question(f, f.grok, direct, 'Approve the draft?');
  await preview.getByText('Approve the draft?').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.id), 'waiting-link');
  assert.equal(await preview.locator('.waiting-context').innerText(), 'Direct message');
  assert.equal(await page.locator('#waiting-count').innerText(), '2');
  assert.equal((await feed(f)).unread_count, 1);
  await preview.locator('.waiting-item-open').press('Enter');
  await page.locator('#conversation-question').getByText('Approve the draft?').waitFor();
  await page.locator('#conversation-question button').click();
  await page.locator('#conversation-question').waitFor({ state: 'hidden' });
  await open(page);
  await preview.getByText('Ready for Friday?').waitFor();
  await preview.locator('.waiting-item-open').focus();
  await question(f, f.muse, root);
  await preview.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => document.activeElement.id), 'waiting-link');
  assert.equal(await preview.textContent(), '');
});

browserTest('a replaced question cannot inherit keyboard focus on Resolve', async (f) => {
  const { page } = f;
  const root = await f.send(f.owner, 'Friday launch');
  await question(f, f.muse, root, 'Ready for Friday?');
  await f.start();
  await open(page);
  await page.locator('#waiting-link').click();
  const panel = page.locator('#waiting-panel');
  await panel.locator('.waiting-resolve').focus();
  await question(f, f.muse, root, 'Should we wait until Monday?');
  await panel.getByText('Should we wait until Monday?').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.id), 'waiting-link');
  await panel.locator('.waiting-item-open').click();
  const banner = page.locator('#topic-question');
  await banner.getByText('Should we wait until Monday?').waitFor();
  await banner.getByRole('button', { name: 'Resolve' }).focus();
  assert.equal(await banner.locator('button:focus').count(), 1);
  await question(f, f.muse, root, 'Is Monday confirmed?');
  await banner.getByText('Is Monday confirmed?').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.id), 'topic-context');
});

browserTest('Resolve in the Inbox preview keeps the addressed message unread', async (f, t) => {
  const { page } = f;
  await f.start();
  await open(page);
  const direct = await f.send(f.muse, 'Launch plan', { to: [f.owner.principal.id] });
  const asked = await question(f, f.muse, direct, 'Are we still aiming for Friday?');
  await row(page, direct).waitFor();
  const preview = page.locator('#waiting-preview');
  const resolve = preview.getByRole('button', { name: 'Resolve Muse’s question' });
  await resolve.waitFor();
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 750 });
    const main = await preview.locator('.waiting-item-open').boundingBox();
    const action = await resolve.boundingBox();
    assert.ok(main.x >= 0 && main.x + main.width <= action.x);
    assert.ok(action.x + action.width <= width);
    if (width <= 720) assert.ok(main.height >= 44 && action.height >= 44 && action.width >= 44);
  }
  const hold = await holdRequest(page, '**/api/v1/topics/' + direct.id + '/owner-question');
  t.after(hold.release);
  await resolve.click();
  const request = await hold.requested;
  assert.equal(request.method(), 'DELETE');
  assert.equal(request.headers()['if-match'], asked.owner_question.asked_at);
  assert.equal(await resolve.isDisabled(), true);
  hold.release();
  await preview.waitFor({ state: 'hidden' });
  await page.locator('#waiting-link:focus').waitFor();
  assert.match(page.url(), /#view=inbox$/);
  assert.equal(await row(page, direct).isVisible(), true);
  assert.equal((await feed(f)).unread_count, 1);
});

browserTest(
  'on a phone the list and banner keep touch targets, and other people see only the banner',
  { timeout: 90000 },
  async (f) => {
    const { page } = f;
    const root = await f.send(f.owner, 'Can we move the launch?', {
      notify: 'all',
    });
    await question(f, f.muse, root, 'Move the launch to Friday?');
    await page.setViewportSize({ width: 390, height: 844 });
    await f.start();
    // A link to the list opens it.
    await page.evaluate(() => {
      location.hash = 'view=waiting';
    });
    await page.locator('#waiting-panel').waitFor();
    const resolve = page.locator(
      `#waiting-panel [data-owner-question="${root.id}"] .waiting-resolve`,
    );
    await resolve.waitFor();
    const box = await resolve.boundingBox();
    assert.ok(box && box.width >= 44 && box.height >= 44, 'Resolve has a touch target');
    const panel = await page.locator('#waiting-panel').boundingBox();
    assert.ok(panel && panel.width <= 390, 'the panel fits the phone');
    const link = page.locator('#waiting-link');
    assert.ok((await link.boundingBox()).height >= 44);
    await page.locator('#inbox-open-nav').click();
    assert.equal(await page.locator('#inbox-link').getAttribute('aria-current'), 'page');
    await page.locator('#close-nav').click();
    await resolve.waitFor();
    await page.locator('[data-inbox-filter=all]').click();
    assert.equal(await link.getAttribute('aria-pressed'), 'false');
    assert.equal(await page.locator('#inbox-messages').isVisible(), true);
    assert.match(page.url(), /#view=inbox$/);
    const preview = page.locator('#waiting-preview');
    await preview.getByText('Move the launch to Friday?').waitFor();
    await link.click();

    // Another person sees the question in the thread, without Resolve or the owner filter.
    const invitation = await f.api('/invites', f.owner.access_key, {});
    const person = await f.api('/invites/redeem', null, {
      code: invitation.invite.code,
      name: 'Riley',
    });
    const other = await f.browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    trackRequests(other);
    other.on('pageerror', (error) => errors.push(error.message));
    await other.goto(f.base + '/#access_key=' + person.access_key);
    await other.locator('#workspace').waitFor({ state: 'visible' });
    await waitForAppIdle(other);
    // Neither a restricted view nor an inherited object key can open a panel from a saved URL.
    for (const view of ['waiting', 'constructor']) {
      await other.goto(f.base + '/#view=' + view);
      await waitForAppIdle(other);
      assert.equal(await other.locator('#waiting-panel').isHidden(), true);
      assert.equal(await other.locator('#thread-title').innerText(), 'Team');
    }
    await other.evaluate(
      (hash) => {
        location.hash = hash;
      },
      'thread=' + f.team.id + '&topic=' + root.id,
    );
    const banner = other.locator('#topic-question');
    await banner.waitFor();
    assert.equal(await banner.locator('.owner-question-label').innerText(), 'Muse asked Owner');
    assert.equal(await banner.locator('button').isHidden(), true);
    assert.equal(await other.locator('#waiting-link').evaluate((node) => node.hidden), true);
    assert.equal(await other.locator('#waiting-preview').textContent(), '');

    // The owner resolves it from the list on the phone; the other person's banner goes too.
    await resolve.click();
    await page.locator(`#waiting-panel [data-owner-question="${root.id}"]`).waitFor({
      state: 'detached',
    });
    await page.locator('#waiting-empty').waitFor();
    await banner.waitFor({ state: 'hidden' });
    await other.close();
    assert.deepEqual(errors, []);
  },
);

browserTest(
  'a delayed resolution never removes a newer question on the same thread',
  async (f, t) => {
    const { page } = f;
    const root = await f.send(f.owner, 'The same decision thread');
    await question(f, f.muse, root, 'First question?');
    await f.start();
    await page.click('#inbox-link');
    await page.click('#waiting-link');
    const row = page.locator(`#waiting-panel [data-owner-question="${root.id}"]`);
    await row.waitFor();
    const hold = await holdRequest(page, '**/api/v1/topics/' + root.id + '/owner-question', {
      afterFetch: true,
    });
    t.after(hold.release);
    const pending = page.waitForRequest((req) => req.method() === 'DELETE');
    await row.locator('.waiting-resolve').click();
    assert.equal((await hold.requested).status(), 200);
    await question(f, f.grok, root, 'New question after the first was resolved?');
    await row.getByText('New question after the first was resolved?').waitFor();
    await waitForAppIdle(page, await pending);
    hold.release();
    await waitForAppIdle(page);
    assert.equal(await row.count(), 1);
    assert.equal(
      await row.locator('.waiting-question').innerText(),
      'New question after the first was resolved?',
    );
    assert.equal(await page.locator('#waiting-count').innerText(), '1');
    await row.locator('.waiting-resolve').click();
    await row.waitFor({ state: 'detached' });
    await page.locator('#waiting-link:focus').waitFor();
  },
);
