import { test } from 'node:test';
import assert from 'node:assert/strict';
import pkg from '../../../package.json' with { type: 'json' };
import { nativeBrowserFixture } from '../../helpers/native-browser.mjs';

test(
  'the owner turns agent CLI self-updates off and on in Settings, and a failed save is undone',
  { timeout: 40000 },
  async (t) => {
    const f = await nativeBrowserFixture(t);
    await f.start();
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

    await page.route('**/api/v1/client/self-update', (route) =>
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
    await page.unroute('**/api/v1/client/self-update');

    await toggle.click();
    await page.waitForFunction(() =>
      document.querySelector('#cli-updates-status').textContent.includes('openrelay update'),
    );
    assert.equal(await toggle.isChecked(), true);
    assert.equal(await allowed(), true);

    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 740 });
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
        false,
      );
      const label = page.locator('.cli-self-update');
      await label.scrollIntoViewIfNeeded();
      assert.ok(await label.evaluate((element) => element.offsetHeight >= 44));
    }
  },
);
