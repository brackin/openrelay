import assert from 'node:assert/strict';
import { captureProof, assertNoHorizontalOverflow } from '../../helpers/browser.mjs';
import { browserTest, waitForAppIdle } from '../../helpers/native-browser.mjs';

const capture = (page, name) =>
  captureProof(
    page,
    `management-layout/${process.env.OPENRELAY_MANAGEMENT_PROOF_PREFIX || 'after'}-${name}.png`,
    { fullPage: !name.includes('dialog'), animations: 'disabled' },
  );

browserTest(
  'Workspace starts with the profile and keeps sign out after the settings',
  async ({ page, base, signIn }) => {
    await signIn();
    await page.goto(base + '/agents.html');
    await page.locator('#access-tab').press('Enter');
    await page.locator('#access:focus').waitFor();
    await waitForAppIdle(page);
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'edit-account');
    const logout = page.getByRole('button', { name: 'Sign out', exact: true });
    await page.locator('#export-history').press('Tab');
    assert.ok(await logout.evaluate((button) => document.activeElement === button));
    await page.setViewportSize({ width: 320, height: 680 });
    await logout.scrollIntoViewIfNeeded();
    assert.ok(
      await logout.evaluate((button) => {
        const { left, top, width, height } = button.getBoundingClientRect();
        return (
          height >= 44 &&
          button.contains(document.elementFromPoint(left + width / 2, top + height / 2))
        );
      }),
    );
  },
);

browserTest(
  'opening an agent’s keys keeps the focused disclosure below the Settings bar in a short window',
  async ({ page, base, muse, signIn }) => {
    await page.setViewportSize({ width: 1200, height: 330 });
    await signIn();
    await page.goto(base + '/agents.html');
    await page.locator(`[data-agent-id="${muse.principal.id}"]`).click();
    await page.locator('#agent-advanced summary').click();
    await page.locator('#agent-keys').click();
    await page.locator('#token-list tr').first().waitFor();
    await waitForAppIdle(page);
    assert.ok(
      await page.locator('#access-keys summary').evaluate((summary) => {
        const bounds = summary.getBoundingClientRect();
        return (
          document.activeElement === summary &&
          bounds.top >= document.querySelector('.topbar').getBoundingClientRect().bottom &&
          bounds.bottom <= innerHeight
        );
      }),
    );
  },
);

browserTest(
  'Access stays readable at narrow widths with long names and device labels, and its forms remain usable',
  async ({ page, api, owner, base, app }) => {
    const invitation = await api('/invites', owner.access_key, {});
    const contact = await api('/invites/redeem', null, {
      code: invitation.invite.code,
      name: 'Darian Shirazi',
    });
    await api('/invites', owner.access_key, {});
    await api('/tokens', owner.access_key, { label: 'MacBook Pro · browser' });
    await page.goto(base + '/manage.html#access_key=' + owner.access_key);
    await page.locator('#access').waitFor();
    await waitForAppIdle(page);
    const manage = page.locator('.contact-options summary');
    const edit = page.locator('.contact-options').getByRole('button', { name: 'Edit profile' });
    await page.evaluate(() => document.fonts.ready);
    const left = await manage.evaluate((node) => node.offsetLeft);
    await manage.press('Enter');
    assert.equal(await manage.evaluate((node) => node.offsetLeft), left);
    await page.keyboard.press('Tab');
    assert.ok(await edit.evaluate((button) => button === document.activeElement));
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Space');
    assert.ok(await edit.isHidden());
    await page.locator('.access-keys summary').click();
    await capture(page, 'desktop');
    await page.setViewportSize({ width: 390, height: 844 });
    await capture(page, 'mobile');
    app.database
      .prepare('UPDATE principals SET name=? WHERE id=?')
      .run('A'.repeat(80), contact.principal.id);
    await api('/tokens', owner.access_key, { label: 'device_'.repeat(11) });
    await page.reload();
    await page.locator('.access-keys summary').click();
    await waitForAppIdle(page);
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 740 });
      await assertNoHorizontalOverflow(page, `Access must not overflow the ${width}px viewport`);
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
