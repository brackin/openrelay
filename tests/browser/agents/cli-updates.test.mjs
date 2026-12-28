import assert from 'node:assert/strict';
import pkg from '../../../package.json' with { type: 'json' };
import { browserTest, routeOnce, waitForAppIdle } from '../../helpers/native-browser.mjs';
import { assertNoHorizontalOverflow } from '../../helpers/browser.mjs';

browserTest(
  'CLI update settings distinguish a rejected save from a lost reply and reuse the saved version',
  { timeout: 40000 },
  async (f) => {
    await f.signIn();
    const { page } = f;
    await page.goto(f.base + '/agents.html');
    const toggle = page.getByRole('checkbox', {
      name: 'Agents may update their Relay CLI on their own',
    });
    await page.locator('#cli-updates summary').click();
    await page.waitForFunction(() => !document.querySelector('#cli-self-update').disabled);
    assert.equal(await toggle.isChecked(), true, 'on by default');
    const status = page.locator('#cli-updates-status');
    assert.match(await status.innerText(), new RegExp(pkg.version.replaceAll('.', '\\.')));
    assert.match(await status.innerText(), /openrelay update/);
    const allowed = async () =>
      (await f.api('/client/release', f.muse.token.token)).self_update.allowed;

    await toggle.click();
    await page.waitForFunction(() =>
      document
        .querySelector('#cli-updates-status')
        .textContent.includes('Automatic updates are off'),
    );
    assert.equal(await toggle.isChecked(), false);
    assert.equal(await allowed(), false, 'agents see the owner’s choice');

    // Reloading shows the saved choice.
    await page.reload();
    await page.locator('#cli-updates summary').click();
    await page.waitForFunction(() => !document.querySelector('#cli-self-update').disabled);
    assert.equal(await toggle.isChecked(), false);

    await routeOnce(page, '**/api/v1/client/self-update', (route) =>
      route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: '{"error":{"message":"Unavailable"}}',
      }),
    );
    await toggle.click();
    await page.waitForFunction(() =>
      document.querySelector('#cli-updates-status').textContent.includes('wasn’t saved'),
    );
    assert.equal(await toggle.isChecked(), false, 'a failed save shows the saved choice');
    assert.equal(await allowed(), false);

    await toggle.click();
    await page.waitForFunction(() =>
      document.querySelector('#cli-updates-status').textContent.includes('openrelay update'),
    );
    assert.equal(await toggle.isChecked(), true);
    assert.equal(await allowed(), true);

    await routeOnce(page, '**/api/v1/client/self-update', async (route) => {
      const saved = await route.fetch();
      assert.ok(saved.ok());
      await route.abort('connectionreset');
    });
    await toggle.click();
    await waitForAppIdle(page);
    assert.equal(await toggle.isChecked(), false);
    assert.equal(await toggle.isEnabled(), true);
    await toggle.click();
    await waitForAppIdle(page);
    assert.equal(await allowed(), true);

    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 740 });
      await assertNoHorizontalOverflow(page);
      const label = page.locator('.cli-self-update');
      await label.scrollIntoViewIfNeeded();
      assert.ok(await label.evaluate((element) => element.offsetHeight >= 44));
    }
  },
);
