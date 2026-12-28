import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture } from '../../helpers/native-browser.mjs';
import { assertNoHorizontalOverflow, captureProof } from '../../helpers/browser.mjs';

test(
  'Help shares app navigation, contents anchors and usable mobile developer documentation',
  { timeout: 60000 },
  async (t) => {
    const { page, base, signIn } = await nativeBrowserFixture(t, {
      pageOptions: { viewport: { width: 390, height: 844 } },
    });
    await signIn();

    const assertFits = (name) => assertNoHorizontalOverflow(page, name + ' overflows the viewport');
    const openGuide = async () => {
      const headerVisible = await page.locator('.topbar').isVisible();
      if (!headerVisible && !(await page.locator('.workspace-links').isVisible()))
        await page.locator('#open-nav').click();
      const link = page
        .locator(headerVisible ? '.topbar' : '.mobile-workspace-links')
        .getByRole('link', { name: 'Help', exact: true });
      assert.equal(await link.isVisible(), true);
      await link.click();
      await page.waitForURL(base + '/guide.html');
      await page.getByRole('heading', { name: 'Help', exact: true }).waitFor({ state: 'visible' });
    };

    await page.goto(base + '/');
    await page.locator('#workspace').waitFor({ state: 'visible' });
    await assertFits('Team');
    await openGuide();
    await assertFits('Help');
    assert.deepEqual(await page.locator('.topbar nav a').allTextContents(), [
      'Chat',
      'Settings',
      'Help',
    ]);
    assert.equal(await page.locator('.topbar nav a[aria-current="page"]').textContent(), 'Help');
    assert.equal(
      await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme),
      'light',
    );
    assert.equal(await page.locator('.help-developers').getAttribute('open'), null);
    const contents = page.getByRole('navigation', { name: 'On this page', exact: true });
    const firstSection = await page.locator('.help-content h2').first().boundingBox();
    assert.ok(firstSection.y < 400, 'Setup should be visible without scrolling past navigation');
    await page.getByRole('link', { name: 'Contents', exact: true }).click();
    assert.ok(
      await contents.evaluate((element) => element.getBoundingClientRect().top < innerHeight),
    );
    await contents.getByRole('link', { name: 'Inbox and notifications', exact: true }).click();
    await page.waitForURL(base + '/guide.html#inbox-and-notifications');
    assert.ok(
      await page
        .locator('#inbox-and-notifications')
        .evaluate((element) => Math.abs(element.getBoundingClientRect().top) < 100),
    );

    await captureProof(page, 'documentation/guide-mobile.png', { fullPage: true });

    const management = page.getByRole('link', { name: 'Workspace', exact: true });
    await management.click();
    await page.waitForURL(base + '/agents.html#access');
    await page.locator('#access').waitFor({ state: 'visible' });

    await page.goto(base + '/guide.html');
    const settings = page.getByRole('link', { name: 'Settings', exact: true }).last();
    await settings.click();
    await page.waitForURL(base + '/agents.html');
    await page.locator('#workspace').waitFor({ state: 'visible' });
    await page.locator('#agent-list .agent-card').first().waitFor({ state: 'visible' });
    await assertFits('Settings');
    await openGuide();

    await page.goto(base + '/product.html');
    assert.equal(await page.locator('html').getAttribute('lang'), 'en');
    const native = page.getByRole('link', { name: 'Server deployment', exact: true }).last();
    await native.click();
    await page.waitForURL(base + '/google-deployment.html');
    await assertFits('Server documentation');
    await page.goto(base + '/protocol.html');
    await assertFits('API documentation');
    assert.notEqual(await page.locator('.help-developers').getAttribute('open'), null);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(base + '/guide.html');
    await assertFits('Desktop Help');
    await captureProof(page, 'documentation/guide-desktop.png', { fullPage: true });
  },
);
