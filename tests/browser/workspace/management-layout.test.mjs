import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { proofDirectory } from '../../helpers/browser.mjs';
import { nativeBrowserFixture, waitForAppIdle } from '../../helpers/native-browser.mjs';

const proof = proofDirectory('management-layout');
await mkdir(proof, { recursive: true });
const capture = (page, name) =>
  page.screenshot({
    path: join(proof, `${process.env.OPENRELAY_MANAGEMENT_PROOF_PREFIX || 'after'}-${name}.png`),
    fullPage: !name.includes('dialog'),
    animations: 'disabled',
  });

test(
  'Access stays readable at narrow widths with long names and device labels, and its forms remain usable',
  { timeout: 45000 },
  async (t) => {
    const f = await nativeBrowserFixture(t),
      { page } = f;
    const invitation = await f.api('/invites', f.owner.access_key, {});
    const contact = await f.api('/invites/redeem', null, {
      code: invitation.invite.code,
      name: 'Darian Shirazi',
    });
    await f.api('/invites', f.owner.access_key, {});
    await f.api('/tokens', f.owner.access_key, { label: 'MacBook Pro · browser' });
    await page.goto(f.base + '/manage.html#access_key=' + f.owner.access_key);
    await page.locator('#access').waitFor();
    await waitForAppIdle(page);
    await page.locator('.access-keys summary').click();
    await capture(page, 'desktop');
    await page.setViewportSize({ width: 390, height: 844 });
    await capture(page, 'mobile');
    f.app.database
      .prepare('UPDATE principals SET name=? WHERE id=?')
      .run('A'.repeat(80), contact.principal.id);
    await f.api('/tokens', f.owner.access_key, { label: 'device_'.repeat(11) });
    await page.reload();
    await page.locator('.access-keys summary').click();
    await waitForAppIdle(page);
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 740 });
      assert.ok(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        `Access must not overflow the ${width}px viewport`,
      );
      for (const selector of ['.principal-card', '.table-scroll', '.settings-nav']) {
        assert.ok(
          await page
            .locator(selector)
            .first()
            .evaluate((element) => {
              const rect = element.getBoundingClientRect();
              return rect.left >= 0 && rect.right <= innerWidth;
            }),
          `${selector} stays within the viewport`,
        );
      }
    }
    assert.equal(
      await page
        .getByRole('table', { name: 'Device access keys' })
        .getByRole('columnheader')
        .count(),
      4,
      'mobile rows keep their table semantics',
    );
    await page.locator('#create-key').click();
    await page.locator('#field-label').fill('Extra device');
    assert.equal(
      await page.locator('#field-label').evaluate((element) => getComputedStyle(element).fontSize),
      '16px',
      'mobile fields must not trigger input zoom',
    );
    assert.ok(
      await page.locator('#modal').evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth;
      }),
    );
    await capture(page, 'dialog-mobile');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#modal').isVisible(), false);
    await page.locator('#logout').waitFor();
    assert.equal(await page.locator('#logout').isEnabled(), true);
  },
);
