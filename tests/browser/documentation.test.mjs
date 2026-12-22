import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { worker } from '../helpers/worker.mjs';
import { createApplication } from '../../server/app.mjs';
import { launchBrowser, proofDirectory } from '../helpers/browser.mjs';

test(
  'Help shares app navigation, contents anchors and usable mobile developer documentation',
  { timeout: 60000 },
  async (t) => {
    const socket = createServer();
    await new Promise((done) => socket.listen(0, '127.0.0.1', done));
    const port = socket.address().port;
    await new Promise((done) => socket.close(done));
    const base = `http://127.0.0.1:${port}`;
    const directory = await mkdtemp(join(tmpdir(), 'apc-documentation-'));
    let app, browser;
    t.after(async () => {
      await browser?.close();
      if (app) {
        app.server.closeAllConnections();
        await app.close();
      }
      await rm(directory, { recursive: true, force: true });
    });
    const setupSecret = 'documentation-fixture-setup-secret-only';
    app = await createApplication({
      worker,
      databasePath: join(directory, 'store.sqlite'),
      setupSecret,
      publicUrl: base,
      assetsDirectory: resolve('public'),
      migrationsDirectory: resolve('migrations'),
    });
    await new Promise((done) => app.server.listen(port, '127.0.0.1', done));

    browser = await launchBrowser();
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const setup = await context.request.post(base + '/api/v1/setup', {
      data: { name: 'Documentation fixture owner', setup_secret: setupSecret },
    });
    assert.equal(setup.status(), 201);
    const owner = await setup.json();
    const agent = await context.request.post(base + '/api/v1/agents', {
      headers: { Authorization: `Bearer ${owner.access_key}` },
      data: { name: 'Documentation fixture agent' },
    });
    assert.equal(agent.status(), 201);
    const session = await context.request.post(base + '/api/v1/session', {
      headers: { Origin: base },
      data: { access_key: owner.access_key },
    });
    assert.equal(session.status(), 200);

    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    const assertFits = async (name) => {
      const dimensions = await page.evaluate(() => ({
        width: innerWidth,
        document: document.documentElement.scrollWidth,
        body: document.body.scrollWidth,
      }));
      assert.ok(
        Math.max(dimensions.document, dimensions.body) <= dimensions.width,
        `${name} overflows a 390px viewport: ${JSON.stringify(dimensions)}`,
      );
    };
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
    assert.ok((await contents.getByRole('link').count()) > 4);
    assert.deepEqual(
      await contents
        .locator('a')
        .evaluateAll((links) =>
          links
            .filter((link) => !document.getElementById(decodeURIComponent(link.hash.slice(1))))
            .map((link) => link.hash),
        ),
      [],
    );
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
    const proof = proofDirectory('documentation');
    await mkdir(proof, { recursive: true });
    await page.screenshot({ path: join(proof, 'guide-mobile.png'), fullPage: true });

    const management = page.getByRole('link', { name: 'Workspace', exact: true });
    assert.equal(await management.getAttribute('href'), '/agents.html#access');
    await management.click();
    await page.waitForURL(base + '/agents.html#access');
    await page.locator('#access').waitFor({ state: 'visible' });

    await page.goto(base + '/guide.html');
    const settings = page.getByRole('link', { name: 'Settings', exact: true }).last();
    assert.equal(await settings.getAttribute('href'), '/agents.html');
    await settings.click();
    await page.waitForURL(base + '/agents.html');
    await page.locator('#workspace').waitFor({ state: 'visible' });
    await page.locator('#agent-list .agent-card').waitFor({ state: 'visible' });
    await assertFits('Settings');
    await openGuide();

    await page.goto(base + '/product.html');
    assert.equal(await page.locator('html').getAttribute('lang'), 'en');
    const native = page.getByRole('link', { name: 'Server deployment', exact: true }).last();
    assert.equal(await native.getAttribute('href'), '/google-deployment.html');
    await native.click();
    await page.waitForURL(base + '/google-deployment.html');
    await assertFits('Server documentation');
    await page.goto(base + '/protocol.html');
    await assertFits('API documentation');
    assert.notEqual(await page.locator('.help-developers').getAttribute('open'), null);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(base + '/guide.html');
    await assertFits('Desktop Help');
    await page.screenshot({ path: join(proof, 'guide-desktop.png'), fullPage: true });
    assert.deepEqual(pageErrors, []);
  },
);
