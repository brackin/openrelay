import assert from 'node:assert/strict';
import { browserTest, waitForAppIdle } from '../../helpers/native-browser.mjs';

browserTest(
  'Settings shows a single offline notice and keeps edits through reconnect',
  async ({ page, base, signIn }) => {
    await signIn();
    await page.goto(base + '/agents.html#instructions');
    await page.locator('#edit-skill').click();
    const field = page.locator('#skill-instructions');
    await field.fill('Keep this draft.');
    await waitForAppIdle(page);
    await page.context().setOffline(true);
    try {
      await page.locator('#page-error').filter({ hasText: 'offline' }).waitFor();
      assert.equal(
        await page
          .getByText(/you.re offline/i)
          .filter({ visible: true })
          .count(),
        1,
      );
      assert.doesNotMatch(await page.innerText('body'), /draft is saved/i);
    } finally {
      await page.context().setOffline(false);
    }
    await page.locator('#page-error').waitFor({ state: 'hidden' });
    assert.equal(await field.inputValue(), 'Keep this draft.');
  },
);

browserTest(
  'Workspace reflects installation in the current tab and recovers a failed install prompt',
  async ({ page, base, signIn }) => {
    await signIn();
    await page.goto(base + '/agents.html#access');
    const install = page.locator('#install-app-settings');
    await install.waitFor();
    await page.evaluate(() => {
      const event = new Event('beforeinstallprompt', { cancelable: true });
      event.prompt = async () => {
        throw new Error('Prompt expired');
      };
      window.dispatchEvent(event);
    });
    await install.click();
    await page.locator('#modal').waitFor({ timeout: 3000 });
    assert.match(await page.innerText('#modal-description'), /Install app|Home Screen/i);
    await page.locator('#modal-submit').click();
    await page.evaluate(() => window.dispatchEvent(new Event('appinstalled')));
    assert.equal(await install.innerText(), 'App installed');
    assert.ok(await install.isDisabled());
  },
);
