import { seedProjectChannel } from '../../helpers/project-channel.mjs';
import { browserTest, waitForAppIdle } from '../../helpers/native-browser.mjs';

// Controls that are disabled, hidden or redrawn while they work must not drop keyboard focus.

/** Waits until focus is on an element that matches. */
const focused = (page, selector) =>
  page.waitForFunction((value) => document.activeElement?.matches(value), selector, {
    timeout: 5000,
  });
async function press(locator) {
  // Playwright focuses an element that is still hidden without doing anything.
  await locator.waitFor();
  await locator.press('Enter');
}

browserTest(
  'saving in the agent dialog and closing it keep focus where it was',
  { timeout: 60000 },
  async (f) => {
    const { page, base, muse } = f;
    page.on('dialog', (question) => question.accept());
    await f.signIn();
    await page.goto(base + '/agents.html');
    const row = `#agent-list [data-agent-id="${muse.principal.id}"]`;
    await press(page.locator(row));
    await page.locator('#agent-edit summary').click();
    await page.locator('#agent-profile-name').fill('Muse Two');
    await press(page.locator('#agent-profile-save'));
    await page.locator('#agent-profile-result', { hasText: 'Changes saved.' }).waitFor();
    await focused(page, '#agent-profile-save');

    await page.locator('#agent-instructions summary').click();
    await page.locator('#role-text:enabled').fill('Answer questions about releases.');
    await press(page.locator('#role-save'));
    await page.locator('#role-status', { hasText: /saved/i }).waitFor();
    await focused(page, '#role-text');
    await press(page.locator('#role-clear'));
    await focused(page, '#role-text');

    await page.locator('#agent-detail-close').focus();
    await page.keyboard.press('Enter');
    await page.locator('#agent-dialog').waitFor({ state: 'hidden' });
    await focused(page, row);
  },
);

browserTest(
  'editing the shared instructions moves focus into the editor and back',
  { timeout: 60000 },
  async (f) => {
    const { page, base } = f;
    await f.signIn();
    await page.goto(base + '/agents.html#instructions');
    const edit = page.locator('#edit-skill'),
      editor = page.locator('#skill-instructions');
    await press(edit);
    await focused(page, '#skill-instructions');
    await press(page.locator('#cancel-skill'));
    await focused(page, '#edit-skill');
    await press(edit);
    await editor.fill((await editor.inputValue()) + '\nKeep answers short.');
    await press(page.locator('#save-skill'));
    await focused(page, '#edit-skill');
  },
);

browserTest(
  'revoking a key or an invitation and disabling a contact keep focus on the page',
  { timeout: 60000 },
  async (f) => {
    const { page, base, api, owner } = f;
    const { invite } = await api('/invites', owner.access_key, {});
    const dana = await api('/invites/redeem', null, { name: 'Dana', code: invite.code });
    await api('/invites', owner.access_key, {});
    page.on('dialog', (question) => question.accept());
    await f.signIn();
    await page.goto(base + '/agents.html#access');
    await waitForAppIdle(page);
    await press(page.locator('#invite-list').getByRole('button', { name: 'Revoke' }));
    await focused(page, '#invite-human');

    await page.locator('#access-keys summary').click();
    const key = page.locator('#token-list tr', { hasText: 'Muse' });
    await press(key.getByRole('button', { name: 'Revoke' }));
    await focused(page, '#access-keys summary');

    const card = `[data-person="${dana.principal.id}"]`;
    await page.locator(card + ' summary').click();
    await press(page.locator(card).getByRole('button', { name: 'Disable' }));
    await page.locator(card).waitFor({ state: 'detached' });
    await focused(page, '#show-disabled');
    await page.keyboard.press('Space');
    await page.locator(card + ' summary').click();
    await press(page.locator(card).getByRole('button', { name: 'Enable' }));
    await page.locator(card + ' .badge:not(.off)').waitFor();
    await focused(page, card + ' summary');
  },
);

browserTest(
  'creating a task, starting a direct message and deleting a channel focus what opened',
  { timeout: 60000 },
  async (f) => {
    const { page, api, owner, muse } = f;
    const { thread } = await api('/channels', owner.access_key, { title: 'Short lived' });
    await f.start('thread=' + thread.id);
    await press(page.locator('#channel-options'));
    await press(page.locator('#channel-delete'));
    await page.locator('#channel-heading', { hasText: 'Delete #Short lived?' }).waitFor();
    await press(page.locator('#channel-submit'));
    await page.locator('#thread-title', { hasText: 'Team' }).waitFor();
    await focused(page, '#thread-title');

    await press(page.locator('#new-dm'));
    await page.locator('#dm-person').selectOption(muse.principal.id);
    await press(page.locator('#start-dm'));
    await page.locator('#thread-title', { hasText: 'Muse' }).waitFor();
    await focused(page, '#thread-title');

    await page.locator('#tasks-link').click();
    await page.getByRole('button', { name: 'New task', exact: true }).click();
    await page.locator('#task-title-input').fill('Write the notes');
    await press(page.locator('.task-dialog').getByRole('button', { name: 'Create task' }));
    await page.locator('.task-detail h2', { hasText: 'Write the notes' }).waitFor();
    await focused(page, '.task-detail h2');
  },
);

browserTest(
  'choosing a view in the phone drawer moves focus to its menu button',
  { timeout: 60000 },
  async (f) => {
    seedProjectChannel(f.app.database);
    const { page } = f;
    await f.start();
    await page.setViewportSize({ width: 390, height: 844 });
    await press(page.locator('#open-nav'));
    await press(page.locator('#custom-channels [data-id="thr_channel_projects"]'));
    await page.locator('#thread-title', { hasText: 'Projects' }).waitFor();
    await focused(page, '#open-nav');
  },
);

browserTest(
  'Escape closes the innermost phone control before the drawer',
  async ({ page, start }) => {
    await page.setViewportSize({ width: 390, height: 744 });
    await start();
    await press(page.locator('#open-nav'));
    await focused(page, '#team-link');
    await page.locator('#team-link').dispatchEvent('keydown', { key: 'Escape', isComposing: true });
    await focused(page, '#team-link');
    await press(page.locator('#open-search'));
    await focused(page, '#search-input');
    await page.keyboard.press('Escape');
    await focused(page, '#open-search');
    await press(page.locator('#new-dm'));
    await focused(page, '#dm-person');
    await page.keyboard.press('Escape');
    await focused(page, '#new-dm');
    await page.keyboard.press('Escape');
    await focused(page, '#open-nav');

    await press(page.locator('#open-nav'));
    await press(page.locator('#tasks-link'));
    await press(page.locator('#tasks-open-nav'));
    await page.keyboard.press('Escape');
    await focused(page, '#tasks-open-nav');
  },
);
