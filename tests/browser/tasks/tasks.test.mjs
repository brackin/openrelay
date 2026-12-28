import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { nativeBrowserFixture, waitForAppIdle } from '../../helpers/native-browser.mjs';
import { assertNoHorizontalOverflow, componentPage } from '../../helpers/browser.mjs';

const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const dialogButton = (page, name) => button(page.locator('.task-dialog'), name);

async function fixture(t) {
  const f = await nativeBrowserFixture(t);
  await f.start();
  return f;
}

async function capture(page, name) {
  if (!process.env.OPENRELAY_CAPTURE_DIR) return;
  await mkdir(process.env.OPENRELAY_CAPTURE_DIR, { recursive: true });
  await page.mouse.move(1, 1);
  await page.screenshot({
    animations: 'disabled',
    path: join(process.env.OPENRELAY_CAPTURE_DIR, name + '.png'),
  });
}
// The heading of the group a task's row is listed under.
const groupOf = (page, id) =>
  page
    .locator('.task-group')
    .filter({ has: page.locator(`[data-task-row="${id}"]`) })
    .locator('h2 > span')
    .first()
    .innerText();
async function tasks(page) {
  await page.locator('#tasks-link').click();
  await page.locator('#tasks-panel').waitFor({ state: 'visible' });
  await waitForAppIdle(page);
}
async function mutation(f, id, action, fields = {}, key = f.owner.access_key) {
  const task = (await f.api('/tasks/' + id, key)).task;
  const response = await fetch(f.base + '/api/v1/tasks/' + id + (action ? '/' + action : ''), {
    method: action ? 'POST' : 'PATCH',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...fields,
      expected_revision: task.revision,
      idempotency_key: crypto.randomUUID(),
    }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}
async function create(page, { title = 'Prepare a short research brief', owner } = {}) {
  await button(page, 'New task').click();
  await page.locator('#task-title-input').fill(title);
  await page.locator('#task-description-input').fill('One current answer, with sources.');
  if (owner) await page.locator('#task-owner-input').selectOption(owner);
  await dialogButton(page, 'Create task').click();
  await page.locator('.task-detail h2').filter({ hasText: title }).waitFor();
  await waitForAppIdle(page);
  return new URLSearchParams(new URL(page.url()).hash.slice(1)).get('task');
}

test(
  'Any agent is the default, survives quiet draft recovery and moves to Accepted once one agent claims it',
  { timeout: 70000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await tasks(page);
    const add = button(page, 'New task');
    await page.setViewportSize({ width: 390, height: 844 });
    const target = await add.boundingBox();
    assert.ok(Math.min(target.width, target.height) >= 44);
    await page.setViewportSize({ width: 1280, height: 844 });
    await add.click();
    assert.equal(await page.locator('#task-owner-input').inputValue(), 'any_agent');
    assert.equal(
      await page.locator('#task-owner-input option[value=""]').count(),
      0,
      'creation does not offer the old unassigned choice',
    );
    await page.locator('#task-title-input').fill('Find the best train');
    assert.equal(
      await page.locator('#task-assignment-hint').innerText(),
      'All agents in the workspace get the offer. One can accept.',
    );
    await capture(page, 'tasks-any-agent');
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(
        await page.locator('.task-dialog').evaluate((node) => node.scrollWidth > node.clientWidth),
        false,
        'form fits at ' + width,
      );
      const submit = await page.locator('.task-dialog [data-task-submit]').boundingBox();
      assert.ok(submit.y + submit.height <= 844, 'create action stays visible at ' + width);
      const picker = await page.locator('#task-owner-input').boundingBox();
      assert.ok(picker.height >= 44, 'the native assignee picker fills its touch target');
      assert.ok(
        await page.locator('.task-assignee > :first-child').evaluate((face) => {
          const box = face.getBoundingClientRect();
          return (
            document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.id ===
            'task-owner-input'
          );
        }),
        'the avatar is part of the assignee picker',
      );
      await capture(page, 'tasks-new-' + width);
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.keyboard.press('Escape');
    await tasks(page);
    assert.equal(await button(page, 'Continue your task draft').count(), 0);
    await button(page, 'New task').click();
    assert.equal(
      await page.locator('#task-title-input').inputValue(),
      'Find the best train',
      'draft recovers without a banner',
    );
    assert.equal(await page.locator('#task-owner-input').inputValue(), 'any_agent');
    await dialogButton(page, 'Create task').click();
    await page
      .locator('.task-detail h2')
      .getByText('Find the best train', { exact: true })
      .waitFor();
    const id = new URLSearchParams(new URL(page.url()).hash.slice(1)).get('task');
    const created = (await f.api('/tasks/' + id, f.owner.access_key)).task;
    assert.equal(created.available_to_agents, true);
    assert.equal(created.requested_to, null);
    assert.equal(created.thread_id, null);
    assert.equal(await button(page, 'Claim task').count(), 0, 'owner does not claim agent work');
    await button(page, 'Edit task').click();
    await page.locator('#task-description-input').fill('Compare two routes with sources.');
    await dialogButton(page, 'Save changes').click();
    await page
      .locator('.task-description')
      .getByText('Compare two routes with sources.', { exact: true })
      .waitFor();
    assert.equal(
      (await f.api('/tasks/' + id, f.owner.access_key)).task.available_to_agents,
      true,
      'unrelated edits retain explicit sharing',
    );

    // Work any agent may claim waits with a dashed ring.
    await page.locator(`[data-task-row="${id}"]`).waitFor();
    assert.equal(await groupOf(page, id), 'Waiting');
    assert.match(await page.locator(`[data-task-row="${id}"]`).innerText(), /Any agent/);
    assert.equal(
      await page.locator(`[data-task-row="${id}"] .task-status-mark`).getAttribute('aria-label'),
      'Waiting',
    );
    assert.equal(await page.locator('.tasks-tab').count(), 2, 'Open and Done are the only tabs');
    await page.setViewportSize({ width: 320, height: 844 });
    await assertNoHorizontalOverflow(page, 'the heading and rows fit a narrow screen');
    await capture(page, 'tasks-available-mobile');
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.locator(`[data-task-row="${id}"]`).click();
    const offerTo = async (agent) =>
      (await f.api('/inbox?attention_only=1', agent.token.token)).items.find(
        (message) => message.content?.task_id === id,
      );
    const grokOffer = await offerTo(f.grok),
      museOffer = await offerTo(f.muse);
    assert.ok(grokOffer && museOffer, 'each agent has a private offer waiting');
    await mutation(f, id, 'accept', {}, f.muse.token.token);
    // Whoever has the task open sees the pickup happen, without reloading.
    await page.locator('.task-detail .task-state-label.is-claimed-now').waitFor();
    await page
      .locator('.task-detail .task-facts dd.is-claimed-now')
      .getByText('just picked this up', { exact: true })
      .waitFor();
    await page.locator('.task-detail .task-facts').getByText('Muse', { exact: true }).waitFor();
    assert.equal(
      await offerTo(f.grok),
      undefined,
      'the claim withdraws the offer from the agents who did not get it',
    );
    assert.ok(await offerTo(f.muse), 'the winner still handles their own delivery');
    await page.waitForFunction(
      (task) =>
        document
          .querySelector(`[data-task-row="${task}"]`)
          ?.closest('.task-group')
          ?.querySelector('h2 > span')?.textContent === 'Accepted',
      id,
    );
    assert.equal(
      (await f.api('/tasks/' + id, f.owner.access_key)).task.accepted_by,
      f.muse.principal.id,
    );
    // In the conversation with an agent who did not get it, the offer is one quiet line.
    await page.evaluate((thread) => (location.hash = 'thread=' + thread), grokOffer.thread_id);
    const taken = page.locator(`.task-card.is-taken[data-task-id="${id}"]`);
    await taken.waitFor();
    assert.equal(await taken.locator('.task-card-kicker').innerText(), 'Picked up by Muse');
    assert.equal(await taken.locator('.task-card-meta').count(), 0);
    await capture(page, 'tasks-offer-taken');
    await page.evaluate((thread) => (location.hash = 'thread=' + thread), museOffer.thread_id);
    const kept = page.locator(`.task-card[data-task-id="${id}"]`);
    await kept.locator('.task-card-kicker').getByText('Accepted', { exact: true }).waitFor();
    assert.equal(await kept.evaluate((card) => card.classList.contains('is-taken')), false);
  },
);

test(
  'editing legacy unassigned and inactive assignments keeps their access and omits unchanged assignment fields',
  { timeout: 70000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const privateTask = (await f.api('/tasks', f.owner.access_key, { title: 'Private next step' }))
      .task;
    const inactiveTask = (
      await f.api('/tasks', f.owner.access_key, {
        title: 'Previously assigned work',
        requested_to: f.codex.principal.id,
      })
    ).task;
    const disabled = await fetch(f.base + '/api/v1/principals/' + f.codex.principal.id, {
      method: 'PATCH',
      headers: {
        Authorization: 'Bearer ' + f.owner.access_key,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ active: false }),
    });
    assert.equal(disabled.status, 200);
    await page.reload();
    await waitForAppIdle(page);
    await tasks(page);
    await button(page, 'New task').click();
    assert.equal(
      await page.locator(`#task-owner-input option[value="${f.codex.principal.id}"]`).count(),
      0,
      'numeric inactive principals are excluded from new assignments',
    );
    assert.equal(
      await page.locator(`#task-owner-input option[value="${f.owner.principal.id}"]`).count(),
      1,
      'the human can still be assigned by name',
    );
    await page.keyboard.press('Escape');
    for (const existing of [privateTask, inactiveTask]) {
      await page.locator(`[data-task-row="${existing.id}"]`).click();
      await button(page, 'Edit task').click();
      const selected = page.locator('#task-owner-input');
      assert.equal(await selected.inputValue(), existing.requested_to || '');
      assert.equal(
        await selected.locator('option:checked').isDisabled(),
        true,
        'historical assignment is preserved without becoming a new choice',
      );
      await page
        .locator('#task-description-input')
        .fill('Keep the current assignment and visibility.');
      const request = page.waitForRequest(
        (request) =>
          request.method() === 'PATCH' &&
          new URL(request.url()).pathname === '/api/v1/tasks/' + existing.id,
      );
      await dialogButton(page, 'Save changes').click();
      const payload = (await request).postDataJSON();
      assert.equal('requested_to' in payload, false);
      assert.equal('available_to_agents' in payload, false);
      await page.locator('.task-dialog').waitFor({ state: 'hidden' });
      const saved = (await f.api('/tasks/' + existing.id, f.owner.access_key)).task;
      assert.equal(saved.requested_to, existing.requested_to);
      assert.equal(saved.available_to_agents, false);
      assert.equal(saved.thread_id, null);
    }
    const inaccessible = await fetch(f.base + '/api/v1/tasks/' + privateTask.id, {
      headers: { Authorization: 'Bearer ' + f.muse.token.token },
    });
    assert.equal(inaccessible.status, 404, 'editing a private task never shares it with agents');
  },
);

test('an unfinished edit does not hide the next task drafted from chat', async (t) => {
  const f = await fixture(t);
  const { page } = f;
  await tasks(page);
  const id = await create(page);
  const title = page.locator('#task-title-input');
  await button(page, 'Edit task').click();
  await title.fill('Keep my edit');
  await page.keyboard.press('Escape');
  await page.locator('#team-link').click();
  const message = await f.send(f.owner, 'Another request', {
    notify: 'all',
  });
  const row = page.locator(`[data-message="${message.id}"]`).first();
  await row.hover();
  await row.getByRole('button', { name: 'Create task from message' }).click();
  await title.fill('Follow up in Team');
  await page.keyboard.press('Escape');
  await page.reload();
  await tasks(page);
  await button(page, 'New task').click();
  assert.equal(await title.inputValue(), 'Follow up in Team');
  await button(page, 'Create task').click();
  await page.locator('.task-detail h2').filter({ hasText: 'Follow up in Team' }).waitFor();
  const created = new URLSearchParams(new URL(page.url()).hash.slice(1)).get('task');
  assert.equal(
    (await f.api('/tasks/' + created, f.owner.access_key)).task.source_message_id,
    message.id,
  );
  await page.locator(`[data-task-row="${id}"]`).click();
  await button(page, 'Edit task').click();
  assert.equal(await title.inputValue(), 'Keep my edit');
});

test(
  'chat pickup cards show the available state and assignment changes keep conversation scope',
  { timeout: 70000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const source = await f.send(f.owner, 'Someone compare the hotels', {
      notify: 'all',
    });
    await page.locator(`[data-message="${source.id}"]`).first().waitFor();
    await page.locator(`[data-message="${source.id}"]`).first().hover();
    await page
      .locator(`[data-message="${source.id}"]`)
      .first()
      .getByRole('button', { name: 'Create task from message' })
      .click();
    await page.locator('#task-title-input').fill('Compare hotels');
    assert.equal(
      await page.locator('#task-assignment-hint').innerText(),
      'Posts in Team. All agents in this conversation get the offer. One can accept.',
    );
    await page.keyboard.press('Escape');
    await tasks(page);
    assert.equal(await button(page, 'Continue your task draft').count(), 0);
    await button(page, 'New task').click();
    assert.equal(
      await page.locator('#task-title-input').inputValue(),
      'Compare hotels',
      'New task quietly recovers a draft from chat',
    );
    assert.equal(await page.locator('#task-owner-input').inputValue(), 'any_agent');
    assert.equal(
      await page.locator('#task-assignment-hint').innerText(),
      'Posts in Team. All agents in this conversation get the offer. One can accept.',
      'draft retains its conversation visibility',
    );
    await dialogButton(page, 'Create task').click();
    await page.locator('.task-detail h2').getByText('Compare hotels', { exact: true }).waitFor();
    const id = new URLSearchParams(new URL(page.url()).hash.slice(1)).get('task');
    assert.equal(
      (await f.api('/tasks/' + id, f.owner.access_key)).task.source_message_id,
      source.id,
      'recovered draft keeps its source message',
    );
    await button(page, 'Edit task').click();
    await page.getByLabel('Assign to', { exact: true }).selectOption(f.grok.principal.id);
    await dialogButton(page, 'Save changes').click();
    await page.locator('.task-dialog').waitFor({ state: 'hidden' });
    const assigned = (await f.api('/tasks/' + id, f.owner.access_key)).task;
    assert.equal(assigned.available_to_agents, false);
    assert.equal(assigned.requested_to, f.grok.principal.id);
    assert.equal(assigned.thread_id, f.team.id);
    await button(page, 'Edit task').click();
    await page.getByLabel('Assign to', { exact: true }).selectOption({ label: 'Any agent' });
    await dialogButton(page, 'Save changes').click();
    await page.locator('.task-dialog').waitFor({ state: 'hidden' });
    const available = (await f.api('/tasks/' + id, f.owner.access_key)).task;
    assert.equal(available.available_to_agents, true);
    assert.equal(available.requested_to, null);
    assert.equal(available.thread_id, f.team.id);
    const messages = (await f.api('/topics/' + source.id + '?limit=100', f.owner.access_key)).items
      .filter((message) => message.content?.task_id === id)
      .sort((a, b) => a.seq - b.seq);
    assert.deepEqual(
      messages.map((message) => message.content.event),
      ['available', 'assigned', 'available'],
      'each assignment transition creates one legitimate attention card',
    );
    assert.equal(new Set(messages.map((message) => message.id)).size, 3);
    assert.ok(messages.every((message) => message.topic_root_id === source.id));
    await button(page, 'Original discussion').click();
    const cards = messages.map((message) =>
      page.locator(`#topic-panel [data-message="${message.id}"] .task-card[data-task-id="${id}"]`),
    );
    for (const card of cards) {
      await card.locator('.task-card-kicker').getByText('Waiting', { exact: true }).waitFor();
      assert.equal(await card.locator('.task-card-meta').innerText(), 'Any agent');
    }
    assert.equal(
      await page.locator(`#topic-panel .task-card[data-task-id="${id}"]`).count(),
      messages.length,
      'one live card per event, without duplicate rendering',
    );
    await mutation(f, id, 'accept', {}, f.muse.token.token);
    await page
      .locator(`#topic-panel .task-card.is-claimed-now[data-task-id="${id}"]`)
      .first()
      .waitFor();
    for (const card of cards) {
      await card.locator('.task-card-kicker').getByText('Accepted', { exact: true }).waitFor();
      assert.equal(await card.locator('.task-card-meta').innerText(), 'Muse');
    }
  },
);

test(
  'Tasks owns durable requests, keeps a deadline an agent set, preserves drafts, and requires a result for completion',
  { timeout: 70000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await page.locator('#main-message').fill('A chat draft stays here');
    await tasks(page);
    assert.equal(await page.locator('#tasks-link').getAttribute('aria-current'), 'page');
    assert.equal(await page.locator('#team-link').getAttribute('aria-current'), 'false');
    assert.equal(await page.locator('.task-row').count(), 0, 'no mock records are published');
    const id = await create(page, { owner: f.owner.principal.id });
    await capture(page, 'tasks-desktop');
    const task = (await f.api('/tasks/' + id, f.owner.access_key)).task;
    assert.equal(task.status, 'open');
    assert.equal(task.accepted_by, null);
    assert.equal(task.due_at, null, 'the page sets no deadline');
    // A deadline an agent set shows in the pane and survives an edit from the page.
    await mutation(f, id, '', {
      due_at: '2027-06-16T21:30:00Z',
      due_timezone: 'America/Los_Angeles',
    });
    await page.locator('.task-facts').getByText('Due', { exact: true }).waitFor();
    const viewport = page.viewportSize();
    await page.setViewportSize({ width: 965, height: 700 });
    await page.locator('.task-row-due').waitFor();
    assert.ok(
      await page
        .locator('.task-row-title')
        .evaluate((title) => title.scrollWidth <= title.clientWidth),
      'a deadline and assignee leave room for a short title beside the detail pane',
    );
    await page.setViewportSize(viewport);
    await button(page, 'Edit task').click();
    assert.equal(await page.locator('#task-due-input').count(), 0, 'the form asks for no deadline');
    await page.locator('#task-description-input').fill('Three checked sources.');
    await dialogButton(page, 'Save changes').click();
    await page.locator('.task-dialog').waitFor({ state: 'hidden' });
    const edited = (await f.api('/tasks/' + id, f.owner.access_key)).task;
    assert.equal(edited.description, 'Three checked sources.');
    assert.equal(new Date(edited.due_at).toISOString(), '2027-06-16T21:30:00.000Z');
    assert.equal(edited.due_timezone, 'America/Los_Angeles');
    assert.equal(task.source_message_id, null, 'creation from Tasks invents no chat source');
    await button(page, 'Accept task').click();
    await dialogButton(page, 'Accept task').click();
    await button(page, 'Complete with result').waitFor();
    await button(page, 'Complete with result').click();
    await dialogButton(page, 'Complete with result').click();
    assert.equal((await f.api('/tasks/' + id, f.owner.access_key)).task.status, 'accepted');
    await page.locator('#task-action-text').fill('The brief is ready with three checked sources.');
    // Command-Enter completes from the result field, as the footer says.
    assert.match(await page.locator('.task-dialog .task-submit-hint').innerText(), /to complete$/);
    await page.locator('#task-action-text').press('Meta+Enter');
    await page
      .locator('.task-outcome')
      .getByText('The brief is ready with three checked sources.', { exact: true })
      .waitFor();
    assert.equal((await f.api('/tasks/' + id, f.owner.access_key)).task.status, 'done');
    await page.locator('#team-link').click();
    await waitForAppIdle(page);
    assert.equal(await page.locator('#main-message').inputValue(), 'A chat draft stays here');
    await page.reload();
    await tasks(page);
    await button(page, 'Done').click();
    await page.locator(`[data-task-row="${id}"]`).waitFor();
  },
);

test(
  'chat cards share the task and reflect agent results without a reload',
  { timeout: 70000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const source = await f.send(f.owner, 'Please check the trip timing', {
      notify: 'all',
    });
    await page.locator(`[data-message="${source.id}"]`).first().waitFor();
    await page.locator(`[data-message="${source.id}"]`).first().hover();
    await page
      .locator(`[data-message="${source.id}"]`)
      .first()
      .getByRole('button', { name: 'Create task from message' })
      .click();
    await page.locator('#task-title-input').fill('Check Paris timing');
    await page.locator('#task-owner-input').selectOption(f.muse.principal.id);
    assert.equal(await page.getByText('Context & visibility', { exact: true }).count(), 0);
    await dialogButton(page, 'Create task').click();
    await page.locator('.task-detail h2').filter({ hasText: 'Check Paris timing' }).waitFor();
    const id = new URLSearchParams(new URL(page.url()).hash.slice(1)).get('task');
    await button(page, 'Edit task').click();
    await page
      .locator('#task-description-input')
      .fill('Keep the original discussion when editing.');
    await page.locator('#task-description-input').press('Meta+Enter');
    await page.locator('.task-dialog').waitFor({ state: 'hidden' });
    const edited = (await f.api('/tasks/' + id, f.owner.access_key)).task;
    assert.equal(edited.description, 'Keep the original discussion when editing.');
    assert.equal(edited.source_message_id, source.id);
    await mutation(f, id, 'accept', {}, f.muse.token.token);
    await page
      .locator('.task-detail .task-facts')
      .getByText('Muse', { exact: true })
      .first()
      .waitFor();
    await button(page, 'Original discussion').click();
    await page.locator(`#topic-panel .task-card[data-task-id="${id}"]`).first().waitFor();
    await mutation(
      f,
      id,
      'complete',
      { result: 'Calendar checked. Leave at 9 AM.' },
      f.muse.token.token,
    );
    await page
      .locator('#topic-panel .task-card')
      .filter({ hasText: 'Calendar checked. Leave at 9 AM.' })
      .first()
      .waitFor({ timeout: 15000 });
    await capture(page, 'tasks-chat-card');
  },
);

test('a burst of task changes during a slow card read shares one fresh lookup', async (t) => {
  const page = await componentPage(t, '<a class="task-card" data-task-id="tsk_one"></a>');
  const calls = await page.evaluate(async () => {
    const { createTaskRefresh } = await import('/tasks/task-refresh.js');
    let reads = 0;
    const held = Promise.withResolvers();
    const tasks = createTaskRefresh(
      async () => {
        const revision = ++reads;
        if (revision === 1) await held.promise;
        return { task: { id: 'tsk_one', title: 'Review', status: 'open', revision } };
      },
      (card, { task }) => {
        if (task) card.dataset.loaded = String(task.revision);
      },
    );
    tasks.setIdentity({ id: 'person' });
    const pending = [
      tasks.refresh(),
      tasks.refresh({ force: true }),
      tasks.refresh({ force: true }),
      tasks.refresh(),
    ];
    held.resolve();
    await Promise.all(pending);
    return reads;
  });
  assert.equal(calls, 2);
  assert.equal(await page.locator('.task-card').getAttribute('data-loaded'), '2');
});

test(
  'agent-created channel and topic cards arrive and update in place without a reload',
  { timeout: 70000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await page.locator('#main-message').fill('Keep my chat draft');
    const published = await f.api('/tasks', f.muse.token.token, {
      title: 'Compare the train options',
      description: 'A long note that is only needed in the detail view.',
      thread_id: f.team.id,
      post_to_chat: {},
      requested_to: f.grok.principal.id,
      due_at: '2020-06-16T14:30:00-07:00',
    });
    const card = page.locator(`#messages [data-message="${published.message.id}"] .task-card`);
    await card.getByText('Compare the train options', { exact: true }).waitFor();
    assert.ok(
      !(await card.evaluate((node) => node.outerHTML)).includes(published.task.description),
    );
    assert.match(await card.locator('.task-card-meta').innerText(), /Requested from Grok Bot.*Due/);
    assert.equal(await card.getAttribute('aria-label'), 'Open task: Compare the train options');
    await page.setViewportSize({ width: 320, height: 568 });
    const person = await card.locator('.task-card-person').boundingBox(),
      due = await card.locator('.task-card-due.is-overdue').boundingBox();
    assert.ok(due.y >= person.y + person.height - 1, 'the deadline wraps below the assignee');
    assert.ok(
      await card.evaluate((link) =>
        [link, link.querySelector('.task-card-meta')].every(
          (el) => el.scrollWidth <= el.clientWidth,
        ),
      ),
      'the full deadline and owner fit on the cover display',
    );
    await page.setViewportSize({ width: 1280, height: 900 });
    assert.equal(published.message.sender_id, f.muse.principal.id);
    await mutation(f, published.task.id, 'accept', {}, f.grok.token.token);
    await card.locator('.task-card-kicker').getByText('Accepted', { exact: true }).waitFor();
    await mutation(
      f,
      published.task.id,
      'complete',
      { result: 'Two direct trains fit the plan.' },
      f.grok.token.token,
    );
    await card.getByText('Two direct trains fit the plan.', { exact: true }).waitFor();
    assert.equal(await card.locator('.task-card-kicker').innerText(), 'Done');
    const resultCard = page
      .locator('#messages .task-card.is-completion')
      .getByText('Task result', { exact: true });
    await resultCard.waitFor();
    const resultLink = page.getByRole('link', {
      name: 'Open task result: Compare the train options',
    });
    assert.equal(await resultLink.getAttribute('href'), await card.getAttribute('href'));
    assert.equal(
      await resultLink.locator('.task-card-result').innerText(),
      'Two direct trains fit the plan.',
    );
    assert.equal(
      await card
        .locator('.task-card-result')
        .evaluate((el) => getComputedStyle(el).webkitLineClamp),
      '1',
    );
    assert.ok(await card.locator('.task-card-head .task-card-when').isVisible());
    assert.equal(await card.locator('.task-card-person').innerText(), 'Grok Bot');
    assert.ok(await card.locator('.task-card-due').isVisible());
    assert.equal(await card.locator('.is-overdue').count(), 0, 'a finished task is no longer late');
    assert.equal(await page.locator('#main-message').inputValue(), 'Keep my chat draft');

    const source = await f.send(f.owner, 'Check the hotel too', {
      notify: 'all',
    });
    const reply = await f.api('/tasks', f.muse.token.token, {
      title: 'Check hotel availability',
      thread_id: f.team.id,
      source_message_id: source.id,
      post_to_chat: { reply_to: source.id },
      requested_to: f.grok.principal.id,
    });
    await page.locator(`#messages [data-action="open-topic"][data-id="${source.id}"]`).click();
    const replyCard = page.locator(
      `#topic-messages [data-message="${reply.message.id}"] .task-card`,
    );
    await replyCard.getByText('Check hotel availability', { exact: true }).waitFor();
    assert.equal(
      await page.locator(`#messages .task-card[data-task-id="${reply.task.id}"]`).count(),
      0,
    );
    await mutation(f, reply.task.id, 'accept', {}, f.grok.token.token);
    await replyCard.locator('.task-card-kicker').getByText('Accepted', { exact: true }).waitFor();
    await replyCard.click();
    await page
      .locator('.task-detail h2')
      .getByText('Check hotel availability', { exact: true })
      .waitFor();
    assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('task'), reply.task.id);
  },
);

test(
  'task retries preserve the payload across a dropped and mismatched response and dialogs keep focus',
  { timeout: 70000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await tasks(page);
    const attempts = [];
    await page.route('**/api/v1/tasks', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      attempts.push(route.request().postDataJSON());
      const response = await route.fetch();
      if (attempts.length === 1) return route.abort('failed');
      if (attempts.length === 2) {
        const receipt = await response.json();
        receipt.task.requester_id = 'another_person';
        return route.fulfill({ response, json: receipt });
      }
      return route.fulfill({ response });
    });
    await button(page, 'New task').click();
    await page.locator('#task-title-input').fill('Exactly one task');
    await dialogButton(page, 'Create task').click();
    await button(page, 'Retry save').click();
    await waitForAppIdle(page);
    assert.equal(await page.locator('.task-dialog').isVisible(), true);
    assert.equal(await page.locator('#task-title-input').inputValue(), 'Exactly one task');
    await button(page, 'Retry save').click();
    await page.locator('.task-detail h2').filter({ hasText: 'Exactly one task' }).waitFor();
    assert.equal(attempts.length, 3);
    assert.deepEqual(attempts[1], attempts[0]);
    assert.deepEqual(attempts[2], attempts[0]);
    for (const width of [1280, 960, 736, 390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await assertNoHorizontalOverflow(page, 'no horizontal overflow at ' + width);
      if (width === 390 || width === 320) await capture(page, 'tasks-' + width);
    }
    await capture(page, 'tasks-mobile');
    await button(page, 'Edit task').click();
    assert.ok(
      (await page
        .locator('#task-title-input')
        .evaluate((element) => parseFloat(getComputedStyle(element).fontSize))) >= 16,
    );
    await page.locator('#task-title-input').fill('An unsaved text change');
    await page.keyboard.press('Escape');
    await page.locator('.task-dialog').waitFor({ state: 'hidden' });
    assert.equal(
      await button(page, 'Edit task').evaluate((element) => element === document.activeElement),
      true,
    );
    await button(page, 'Back to Tasks').click();
    await page.locator('.tasks-list').waitFor({ state: 'visible' });
    await page.locator('#tasks-open-nav').click();
    await page.locator('#sidebar').waitFor({ state: 'visible' });
    await page.locator('#close-nav').click();
  },
);

test(
  'editing conflicts preserve text and require a review of the latest revision',
  { timeout: 70000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await tasks(page);
    const id = await create(page);
    await button(page, 'Edit task').click();
    await page.locator('#task-description-input').fill('My important unsaved edit.');
    await mutation(f, id, '', {
      title: 'The current title',
      description: 'A newer saved fact.',
      requested_to: f.grok.principal.id,
      available_to_agents: false,
    });
    await dialogButton(page, 'Save changes').click();
    await page
      .locator('.task-conflict-review')
      .getByText('A newer saved fact.', { exact: true })
      .waitFor();
    assert.equal(
      await page.locator('#task-description-input').inputValue(),
      'My important unsaved edit.',
    );
    await button(page, 'Keep my edits on this version').click();
    assert.equal(await page.locator('#task-title-input').inputValue(), 'The current title');
    assert.equal(
      await page.locator('#task-owner-input').inputValue(),
      f.grok.principal.id,
      'an untouched assignment adopts the reviewed latest assignment',
    );
    await dialogButton(page, 'Save').click();
    await page
      .locator('.task-description')
      .getByText('My important unsaved edit.', { exact: true })
      .waitFor();
    const saved = (await f.api('/tasks/' + id, f.owner.access_key)).task;
    assert.equal(saved.revision, 3);
    assert.equal(saved.title, 'The current title');
    assert.equal(
      saved.requested_to,
      f.grok.principal.id,
      'saving unrelated fields does not restore the old assignment',
    );
    await button(page, 'Edit task').click();
    await page.locator('#task-title-input').fill('Recover this edit after closing');
    await page.keyboard.press('Escape');
    await mutation(f, id, '', { description: 'New details while the editor was closed.' });
    await page.locator('.task-description').filter({ hasText: 'New details' }).waitFor();
    await button(page, 'Edit task').click();
    assert.equal(
      await page.locator('#task-title-input').inputValue(),
      'Recover this edit after closing',
    );
    assert.equal(
      await page.locator('#task-description-input').inputValue(),
      'New details while the editor was closed.',
    );
    await dialogButton(page, 'Save changes').click();
    await button(page, 'Keep my edits on this version').click();
    await dialogButton(page, 'Save').click();
    await page.locator('.task-dialog').waitFor({ state: 'hidden' });
    const updated = (await f.api('/tasks/' + id, f.owner.access_key)).task;
    assert.equal(updated.title, 'Recover this edit after closing');
    assert.equal(updated.description, 'New details while the editor was closed.');
  },
);

test(
  'progress conflicts preserve results and require a valid reviewed transition',
  { timeout: 70000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await tasks(page);
    const id = await create(page, { owner: f.owner.principal.id });
    await mutation(f, id, 'accept');
    await button(page, 'Complete with result').waitFor();
    await button(page, 'Complete with result').click();
    await page.locator('#task-action-text').fill('My carefully checked result.');
    await mutation(f, id, '', {
      description: 'Context updated while the result was being written.',
    });
    await dialogButton(page, 'Complete with result').click();
    await page
      .locator('.task-conflict-review')
      .getByText('Context updated while the result was being written.', { exact: true })
      .waitFor();
    assert.equal(
      await page.locator('#task-action-text').inputValue(),
      'My carefully checked result.',
    );
    assert.equal(await page.locator('[data-task-submit]').isDisabled(), true);
    await button(page, 'Use latest version').click();
    await dialogButton(page, 'Complete with result').click();
    await page
      .locator('.task-outcome')
      .getByText('My carefully checked result.', { exact: true })
      .waitFor();
    assert.equal(
      (await f.api('/tasks/' + id, f.owner.access_key)).task.result,
      'My carefully checked result.',
    );
    await mutation(f, id, 'reopen');
    await button(page, 'Complete with result').click();
    await page.locator('#task-action-text').fill('Keep this second result.');
    await mutation(f, id, 'complete', { result: 'Someone resolved it already.' });
    await dialogButton(page, 'Complete with result').click();
    await page
      .locator('.task-conflict-review')
      .getByText('Someone resolved it already.', { exact: true })
      .waitFor();
    assert.equal(await page.locator('#task-action-text').inputValue(), 'Keep this second result.');
    assert.equal(
      await button(page, 'Use latest version').count(),
      0,
      'an invalid transition cannot be retried',
    );
    assert.equal(await page.locator('[data-task-submit]').isDisabled(), true);
    assert.equal((await f.api('/tasks/' + id, f.owner.access_key)).task.status, 'done');
  },
);

test(
  'a reopened uncertain action keeps its result when a revision conflict is discovered',
  { timeout: 70000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await tasks(page);
    const id = await create(page, { owner: f.owner.principal.id });
    await mutation(f, id, 'accept');
    await button(page, 'Complete with result').waitFor();
    await button(page, 'New task').click();
    await page.locator('#task-title-input').fill('Keep this separate draft');
    await page.keyboard.press('Escape');
    let dropped = false;
    await page.route('**/api/v1/tasks/' + id + '/complete', async (route) => {
      if (!dropped) {
        dropped = true;
        return route.abort('failed');
      }
      return route.continue();
    });
    await button(page, 'Complete with result').click();
    await page.locator('#task-action-text').fill('The outcome survives closing this dialog.');
    await dialogButton(page, 'Complete with result').click();
    await button(page, 'Retry save').waitFor();
    await page.keyboard.press('Escape');
    await mutation(f, id, '', { description: 'Updated context before retry.' });
    await button(page, 'Complete with result').click();
    await dialogButton(page, 'Retry save').click();
    await page
      .locator('.task-conflict-review')
      .getByText('Updated context before retry.', { exact: true })
      .waitFor();
    assert.equal(
      await page.locator('#task-retry-text').inputValue(),
      'The outcome survives closing this dialog.',
    );
    await button(page, 'Use latest version').click();
    assert.equal(
      await page.locator('#task-action-text').inputValue(),
      'The outcome survives closing this dialog.',
    );
    await dialogButton(page, 'Complete with result').click();
    await page
      .locator('.task-outcome')
      .getByText('The outcome survives closing this dialog.', { exact: true })
      .waitFor();
    await button(page, 'New task').click();
    assert.equal(await page.locator('#task-title-input').inputValue(), 'Keep this separate draft');
  },
);

test('a failed task save can be resumed immediately and a rejected retry returns to the draft', async (t) => {
  const { page } = await fixture(t);
  await tasks(page);
  let attempts = 0;
  await page.route('**/api/v1/tasks', (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    if (++attempts === 1) return route.abort('failed');
    return route.fulfill({ status: 400, json: { error: { message: 'Check the title.' } } });
  });
  await button(page, 'New task').click();
  await page.locator('#task-title-input').fill('Review scope');
  await dialogButton(page, 'Create task').click();
  await dialogButton(page, 'Retry save').waitFor();
  await page.keyboard.press('Escape');
  const notice = page.locator('.tasks-list .task-draft-notice');
  assert.ok(await notice.isVisible());
  await notice.click();
  await dialogButton(page, 'Retry save').click();
  await page.locator('.task-form-error').filter({ hasText: 'Check the title.' }).waitFor();
  assert.ok(await page.locator('[data-task-submit]').isDisabled());
  await page.keyboard.press('Escape');
  assert.equal(await notice.count(), 0);
  await button(page, 'New task').click();
  assert.equal(await page.locator('#task-title-input').inputValue(), 'Review scope');
  assert.equal(attempts, 2);
});

test(
  'task shortcut validates required fields and creates only once',
  { timeout: 70000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await tasks(page);
    await button(page, 'New task').click();
    await page.locator('#task-title-input').press('Meta+Enter');
    assert.equal((await f.api('/tasks', f.owner.access_key)).items.length, 0);
    assert.equal(await page.locator('.task-submit-hint').count(), 1);
    assert.equal(await page.locator('.task-placement').count(), 0);
    await page.locator('#task-title-input').fill('Keyboard-created task');
    await page.locator('#task-description-input').press('Meta+Enter');
    await page.locator('.task-dialog').waitFor({ state: 'hidden' });
    const items = (await f.api('/tasks', f.owner.access_key)).items;
    assert.equal(items.length, 1);
    assert.equal(items[0].available_to_agents, true);
  },
);

test('switching tasks keeps the live rows and ignores an older detail still loading', async (t) => {
  const f = await fixture(t);
  const { page } = f;
  const add = async (title) =>
    (await f.api('/tasks', f.owner.access_key, { title, available_to_agents: true })).task;
  const first = await add('Plan a route');
  const second = await add('Check departure times');
  await tasks(page);
  const row = (task) => page.locator('[data-task-row="' + task.id + '"]');
  const listCalls = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/v1/tasks') listCalls.push(request.url());
  });
  const held = Promise.withResolvers();
  const started = Promise.withResolvers();
  await page.route('**/api/v1/tasks/' + first.id, async (route) => {
    started.resolve();
    await held.promise;
    await route.continue();
  });
  const node = await row(second).elementHandle();
  try {
    await row(first).click();
    await started.promise;
    await row(second).click();
    await page
      .locator('.task-detail h2')
      .filter({ hasText: second.title })
      .waitFor({ timeout: 5000 });
  } finally {
    held.resolve();
  }
  await waitForAppIdle(page);
  assert.equal(await page.locator('.task-detail h2').textContent(), second.title);
  assert.equal(await node.evaluate((element) => element.isConnected), true);
  assert.equal(await row(first).getAttribute('aria-current'), 'false');
  assert.equal(await row(second).getAttribute('aria-current'), 'true');
  await button(page, 'Close task').click();
  assert.equal(await page.locator('.task-row.selected').count(), 0);
  assert.deepEqual(listCalls, []);
});

test('activity and historical revisions load on demand and a successful retry replaces the error', async (t) => {
  const f = await fixture(t);
  const { page } = f;
  await tasks(page);
  const calls = [];
  page.on('request', (req) => {
    const path = new URL(req.url()).pathname;
    if (path.includes('/history')) calls.push(path);
  });
  const id = await create(page);
  const path = '/api/v1/tasks/' + id + '/history';
  assert.deepEqual(calls, []);
  await page.locator('.task-history > summary').click();
  const revision = page.locator('.task-history-record > summary').first();
  await revision.waitFor();
  assert.deepEqual(calls, [path]);
  await page.route(
    '**' + path + '/*',
    (route) => route.fulfill({ status: 503, json: { error: { message: 'Unavailable' } } }),
    { times: 1 },
  );
  await revision.click();
  await page.locator('.task-history-error').waitFor({ timeout: 5000 });
  await revision.click();
  await revision.click();
  const snapshot = page.locator('.task-history-snapshot');
  await snapshot.waitFor({ timeout: 5000 });
  assert.match(await snapshot.innerText(), /One current answer/);
  assert.equal(await page.locator('.task-history-error').count(), 0);
  await revision.click();
  await revision.click();
  assert.deepEqual(calls, [path, path + '/1', path + '/1']);
});

test('Activity loads older revisions in place and preserves the page on an interrupted read', async (t) => {
  const f = await nativeBrowserFixture(t);
  const { page, owner } = f;
  const { task } = await f.api('/tasks', owner.access_key, { title: 'Original plan' });
  for (let i = 2; i <= 32; i++) await mutation(f, task.id, '', { title: 'Plan ' + i });
  await f.start();
  await tasks(page);
  await page.locator('[data-task-row="' + task.id + '"]').click();
  const activity = page.locator('.task-history');
  await page.locator('.task-history > summary').click();
  const records = activity.locator('.task-history-record');
  await records.first().waitFor();
  assert.equal(await records.count(), 30);
  const more = button(activity, 'Show older activity');
  assert.equal(await more.count(), 1);
  const first = await records.first().elementHandle();
  await page.route(
    '**/api/v1/tasks/' + task.id + '/history?*',
    async (route) => {
      assert.equal(new URL(route.request().url()).searchParams.get('after'), '3');
      await route.fulfill({ status: 503, json: { error: { message: 'Offline for a moment' } } });
    },
    { times: 1 },
  );
  await more.click();
  await activity.locator('.task-history-error').waitFor();
  assert.equal(await records.count(), 30);
  await more.click();
  await records.nth(31).waitFor();
  assert.equal(await first.evaluate((e) => e.isConnected), true);
  assert.equal(await activity.locator('.task-history-error').count(), 0);
  assert.equal(await more.count(), 0);
  await records.last().locator('summary').click();
  await records.last().locator('.task-history-snapshot').waitFor();
  assert.match(await records.last().innerText(), /Original plan/);
  assert.equal(await page.locator('.task-detail h2').innerText(), 'Plan 32');
});

test('wrong task and revision responses cannot silently replace a task or its history', async (t) => {
  const f = await nativeBrowserFixture(t);
  const { page, owner } = f;
  const { task } = await f.api('/tasks', owner.access_key, { title: 'Check this one' });
  const { task: other } = await f.api('/tasks', owner.access_key, { title: 'Another task' });
  await f.start();
  await tasks(page);
  await page.route(
    '**/api/v1/tasks/' + task.id,
    (route) => route.fulfill({ json: { task: other } }),
    { times: 1 },
  );
  await page.locator('[data-task-row="' + task.id + '"]').click();
  await waitForAppIdle(page);
  assert.equal(await page.locator('.task-detail h2', { hasText: other.title }).count(), 0);
  assert.equal(await page.locator('.tasks-status.is-error').isVisible(), true);
  assert.equal(await page.locator('.task-detail-loading').count(), 0);
  await page.getByRole('button', { name: 'Retry loading task', exact: true }).click();
  await page.locator('.task-detail h2', { hasText: task.title }).waitFor();
  assert.equal(await page.locator('.tasks-status.is-error').isVisible(), false);
  await page.locator('.task-history > summary').click();
  await page.route(
    '**/api/v1/tasks/' + task.id + '/history/1',
    (route) =>
      route.fulfill({
        json: { task: { ...task, revision: 2 }, historical: true, current_revision: 2 },
      }),
    { times: 1 },
  );
  const first = page.locator('.task-history-record').first();
  await first.locator('summary').click();
  await waitForAppIdle(page);
  assert.equal(await first.locator('.task-history-error').isVisible(), true);
  assert.equal(await first.locator('.task-history-snapshot').count(), 0);
});

test('phone tasks distinguish unassigned work from an open handoff by icon and accessible name', async (t) => {
  const f = await nativeBrowserFixture(t);
  const { page, owner } = f;
  await f.api('/tasks', owner.access_key, { title: 'Write the announcement' });
  await f.api('/tasks', owner.access_key, { title: 'Check setup', available_to_agents: true });
  await page.setViewportSize({ width: 320, height: 640 });
  await f.start();
  await page.click('#open-nav');
  await page.click('#tasks-link');
  const unassigned = page.getByRole('button', { name: /Write the announcement.*Unassigned/i });
  const available = page.getByRole('button', { name: /Check setup.*Any agent/i });
  await unassigned.locator('.task-owner-any:not(.is-available) svg').waitFor();
  await available.locator('.task-owner-any.is-available svg').waitFor();
  await available.click();
  await page.locator('.task-fact-person .task-owner-any.is-available svg').waitFor();
  assert.equal(await page.locator('.tasks-heading').isVisible(), false);
  const back = button(page, 'Back to Tasks');
  assert.ok((await back.boundingBox()).height >= 44);
  await back.press('Enter');
  assert.ok(await available.evaluate((row) => row === document.activeElement));
  assert.ok(await page.locator('.tasks-heading').isVisible());
  await unassigned.click();
  // The toolbar is already visible while the selected task is loading.
  await page.getByRole('heading', { name: 'Write the announcement', exact: true }).waitFor();
  assert.equal(await page.locator('.task-state-label').innerText(), 'Unassigned');
});

test('a waiting task names its recipient and can be reassigned without losing the request', async (t) => {
  const f = await nativeBrowserFixture(t);
  const { page, owner, muse, grok } = f;
  const { task } = await f.api('/tasks', owner.access_key, {
    title: 'Review the complete release checklist',
    description: 'Check the installation steps on a new device.',
    requested_to: grok.principal.id,
    due_at: '2027-06-16T21:30:00Z',
  });
  await f.start();
  await tasks(page);
  await page.setViewportSize({ width: 320, height: 640 });
  const row = page.locator(`[data-task-row="${task.id}"]`);
  assert.equal(await groupOf(page, task.id), 'Waiting');
  const title = await row.locator('.task-row-title').boundingBox();
  const preview = row.locator('.task-row-excerpt');
  assert.equal(await preview.innerText(), task.description);
  assert.equal(await preview.getAttribute('aria-hidden'), 'true');
  const due = await row.locator('.task-row-due').boundingBox();
  const name = await row.getByText('Grok Bot', { exact: true }).boundingBox();
  assert.ok(name.width > 40 && name.y >= title.y + title.height - 1);
  assert.ok(due.y >= title.y + title.height - 1 && due.x >= name.x + name.width);
  await assertNoHorizontalOverflow(page, 'a due date leaves room for the name and title');
  await row.click();
  const detail = page.locator('.task-detail');
  await detail.locator('.task-state-label').getByText('Waiting', { exact: true }).waitFor();
  const status = detail.getByRole('link', { name: 'Checks when asked' });
  assert.equal(await status.getAttribute('href'), '/agents.html#agent=' + grok.principal.id);
  const message = (name) => detail.getByRole('link', { name: 'Message ' + name, exact: true });
  const target = ({ principal }) => '/#dm=' + principal.id + '&aboutTask=' + task.id;
  assert.equal(await message('Grok Bot').getAttribute('href'), target(grok));
  assert.ok((await message('Grok Bot').boundingBox()).height >= 44);
  const copy = button(detail, 'Copy prompt');
  await detail.getByText('Ask Grok Bot to check Relay', { exact: true }).waitFor();
  assert.ok((await copy.boundingBox()).height >= 44);
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined });
  });
  await copy.click();
  const fallback = detail.getByRole('textbox', { name: 'Prompt for the agent’s app' });
  await fallback.waitFor();
  const prompt = await fallback.inputValue();
  assert.ok(
    prompt.includes(f.base) && prompt.includes(grok.principal.id) && prompt.includes(task.id),
  );
  assert.ok(
    !prompt.includes(task.title) &&
      !prompt.includes(task.description) &&
      !prompt.includes(owner.access_key),
  );
  assert.ok(
    await fallback.evaluate(
      (node) => node === document.activeElement && node.selectionEnd === node.value.length,
    ),
  );
  await assertNoHorizontalOverflow(page, 'message and reassign fit a narrow screen');
  await detail.locator('.task-history > summary').click();
  await detail.locator('.task-history-record').first().waitFor();
  await waitForAppIdle(page);
  await page.context().setOffline(true);
  await detail.locator('.task-receiving').waitFor({ state: 'hidden' });
  assert.equal(await message('Grok Bot').count(), 0);
  assert.equal(await copy.count(), 0);
  assert.equal(await detail.locator('.task-history').evaluate((node) => node.open), true);
  await page.context().setOffline(false);
  await status.waitFor();
  await message('Grok Bot').waitFor();
  assert.equal(await fallback.count(), 0);
  assert.equal(await detail.locator('.task-history').evaluate((node) => node.open), true);
  await button(page, 'Reassign').click();
  const picker = page.locator('#task-owner-input');
  assert.ok(await picker.evaluate((input) => input === document.activeElement));
  assert.equal(await picker.inputValue(), grok.principal.id);
  assert.equal(await page.locator('#task-title-input').inputValue(), task.title);
  await picker.selectOption(muse.principal.id);
  await dialogButton(page, 'Save changes').click();
  await detail.locator('.task-facts').getByText('Muse', { exact: true }).waitFor();
  assert.equal(await status.getAttribute('href'), '/agents.html#agent=' + muse.principal.id);
  assert.equal(await message('Muse').getAttribute('href'), target(muse));
  assert.equal(await message('Grok Bot').count(), 0);
  await detail.getByText('Ask Muse to check Relay', { exact: true }).waitFor();
  await mutation(f, task.id, 'accept', {}, muse.token.token);
  await detail.locator('.task-state-label').getByText('Accepted', { exact: true }).waitFor();
  assert.equal(await button(page, 'Reassign').count(), 0);
  assert.equal(await status.count(), 0);
  assert.equal(await message('Muse').count(), 0);
  assert.equal(await copy.count(), 0);
});

test('linked task choices follow channel membership, including restored drafts and a stale save', async (t) => {
  const f = await fixture(t),
    { page, muse, owner, grok } = f;
  await page.locator('#new-channel').click();
  await page.fill('#channel-name', 'Review');
  await page.locator('#channel-people input[value="' + muse.principal.id + '"]').check();
  await page.click('#channel-submit');
  await page.waitForFunction(
    () => document.querySelector('#main-message').placeholder === 'Message #Review',
  );
  await waitForAppIdle(page);
  await page.fill('#main-message', 'Review this');
  await page.press('#main-message', 'Enter');
  const row = page.locator('#messages [data-message]').filter({ hasText: 'Review this' }).first();
  await row.hover();
  await row.getByRole('button', { name: 'Create task from message' }).click();
  const picker = page.locator('#task-owner-input');
  assert.equal(await picker.inputValue(), muse.principal.id);
  assert.equal(await picker.locator('option[value="' + grok.principal.id + '"]').count(), 0);
  await page.fill('#task-title-input', 'Check the shortlist');
  await page.keyboard.press('Escape');
  await tasks(page);
  await button(page, 'New task').click();
  assert.equal(await picker.inputValue(), muse.principal.id);
  assert.match(await page.locator('#task-assignment-hint').innerText(), /^Posts in Review\./);
  assert.equal(await picker.locator('option[value="' + grok.principal.id + '"]').count(), 0);
  await page.route('**/api/v1/tasks', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    f.app.database.prepare('UPDATE principals SET active=0 WHERE id=?').run(muse.principal.id);
    await route.continue();
  });
  await page.locator('[data-task-submit]').click();
  const error = page.locator('.task-form-error');
  await error.waitFor();
  assert.doesNotMatch(await error.innerText(), /requested_to/);
  await page.waitForFunction(() => !document.querySelector('#task-owner-input').checkValidity());
  assert.equal(await page.locator('#task-title-input').inputValue(), 'Check the shortlist');
  await picker.selectOption(owner.principal.id);
  assert.equal(await picker.evaluate((e) => e.checkValidity()), true);
});

test('without agents a new task starts with me and offers a deliberate future assignment', async (t) => {
  const f = await nativeBrowserFixture(t);
  f.app.database.prepare("UPDATE principals SET active=0 WHERE kind='agent'").run();
  const { page, owner } = f;
  await f.start();
  await tasks(page);
  await button(page, 'New task').click();
  const picker = page.locator('#task-owner-input');
  assert.equal(await picker.inputValue(), owner.principal.id);
  assert.equal(await picker.locator('option:checked').innerText(), 'Me');
  assert.equal(
    await page.getByRole('link', { name: 'Connect an agent', exact: true }).getAttribute('href'),
    '/agents.html#connect-agent',
  );
  await picker.selectOption({ label: 'A future agent' });
  assert.match(await page.locator('#task-assignment-hint').innerText(), /once they join/);
  await picker.selectOption(owner.principal.id);
  await page.fill('#task-title-input', 'My task');
  const saved = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/tasks') && r.request().method() === 'POST',
  );
  await page.locator('[data-task-submit]').click();
  assert.equal((await (await saved).json()).task.requested_to, owner.principal.id);
});

test('a failed filter change clears rows and pagination from the previous filter', async (t) => {
  const f = await fixture(t),
    { page } = f;
  await f.api('/tasks', f.owner.access_key, { title: 'Still open' });
  await page.route('**/api/v1/tasks?*', async (route) => {
    if (new URL(route.request().url()).searchParams.get('status') === 'done')
      return route.fulfill({ status: 503, json: { error: { message: 'Try again' } } });
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), has_more: true },
    });
  });
  await tasks(page);
  await page.locator('.task-load-more').waitFor();
  await page.click('.tasks-tab[data-filter="done"]');
  await page.locator('.tasks-status.is-error').waitFor();
  assert.equal(await page.locator('[data-task-row], .task-load-more').count(), 0);
});

test('a Tasks response with no items field reports a load error', async (t) => {
  const { page } = await fixture(t);
  await page.route('**/api/v1/tasks?*', (route) => route.fulfill({ json: { has_more: false } }), {
    times: 1,
  });
  await tasks(page);
  assert.equal(await page.locator('.tasks-status.is-error').isVisible(), true);
  await button(page, 'Retry loading tasks').click();
  await page.locator('.tasks-empty', { hasText: 'No open tasks' }).waitFor();
  assert.equal(await page.locator('.tasks-status.is-error').isVisible(), false);
});
