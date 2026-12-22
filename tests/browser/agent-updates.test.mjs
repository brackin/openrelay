import { test } from 'node:test';
import assert from 'node:assert/strict';
import pkg from '../../package.json' with { type: 'json' };
import { nativeBrowserFixture } from '../helpers/native-browser.mjs';

async function fixture(t) {
  const f = await nativeBrowserFixture(t);
  await f.start();
  await f.page.goto(f.base + '/agents.html');
  await f.page.locator('.agent-card').first().waitFor();
  return f;
}
async function details(f, agent = f.muse) {
  await f.page.locator(`[data-agent-id="${agent.principal.id}"]`).click();
  await f.page.locator('#agent-profile-form').waitFor();
}

test(
  'existing connection update guidance distinguishes MCP from CLI without invitations or mutations',
  { timeout: 40000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await details(f);
    const writes = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.startsWith('/api/') && request.method() !== 'GET')
        writes.push(request.method() + ' ' + new URL(request.url()).pathname);
    });
    await page.evaluate(() =>
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text) => {
            window.copiedUpdate = text;
          },
        },
      }),
    );
    await page.getByRole('button', { name: 'Update connection', exact: true }).click();
    await page.waitForFunction(() =>
      document
        .querySelector('#agent-update-release')
        .textContent.startsWith('Available from this workspace:'),
    );
    assert.match(
      await page.locator('#agent-update-release').innerText(),
      new RegExp(pkg.version.replaceAll('.', '\\.')),
    );
    let text = await page.locator('#agent-update-instructions').inputValue();
    assert.ok(text.includes(f.base + '/mcp') && text.includes(f.muse.principal.id));
    assert.match(text, /tool-metadata refresh control/);
    assert.match(text, /Server feature support alone does not prove/);
    await page.locator('#agent-update-method').selectOption('cli');
    text = await page.locator('#agent-update-instructions').inputValue();
    assert.match(text, /exact executable and private profile/);
    assert.match(text, /global package update does not replace a copied standalone client/);
    assert.match(
      await page.locator('#agent-update-detail').innerText(),
      /Installed CLI version is unknown/,
    );
    assert.ok(text.includes(f.base + '/references/installation.md#update-an-existing-client'));
    assert.ok(!text.includes(f.owner.access_key) && !text.includes(f.muse.token.token));
    await page.getByRole('button', { name: 'Copy update instructions', exact: true }).click();
    await page.waitForFunction(() =>
      document.querySelector('#agent-update-result').textContent.startsWith('Copied.'),
    );
    assert.equal(await page.evaluate(() => window.copiedUpdate), text);
    assert.deepEqual(
      writes,
      [],
      'viewing or copying guidance cannot update permissions, create invitations or configure receiving',
    );
    assert.equal((await f.api('/me', f.muse.token.token)).principal.id, f.muse.principal.id);
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 640 });
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
        false,
      );
      assert.ok(
        await page
          .locator('#agent-dialog')
          .evaluate((element) => element.getBoundingClientRect().right <= innerWidth),
      );
      assert.equal(
        await page
          .locator('#agent-update-instructions')
          .evaluate((element) => getComputedStyle(element).fontSize),
        '16px',
      );
      const button = page.locator('#agent-update-copy');
      await button.scrollIntoViewIfNeeded();
      assert.ok(await button.evaluate((element) => element.offsetHeight >= 44));
    }
    await page.keyboard.press('Escape');
    await page.waitForFunction(
      () => document.querySelector('#agent-update-instructions').value === '',
    );
    assert.equal(await page.locator('#agent-update-instructions').inputValue(), '');
    await details(f, f.grok);
    assert.equal(await page.locator('#agent-update').isHidden(), true);
  },
);

test(
  'late release responses cannot cross agent details or revive closed update guidance',
  { timeout: 40000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await details(f);
    let release, entered, finished;
    const waiting = new Promise((resolve) => {
      entered = resolve;
    });
    const held = new Promise((resolve) => {
      release = resolve;
    });
    const handled = new Promise((resolve) => {
      finished = resolve;
    });
    await page.route('**/api/v1/status', async (route) => {
      entered();
      await held;
      await route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: '{"error":{"message":"Expired old request"}}',
      });
      finished();
    });
    await page.locator('#agent-detail-update').click();
    await waiting;
    await page.locator('#agent-detail-close').click();
    await details(f, f.grok);
    release();
    await handled;
    await page.unroute('**/api/v1/status');
    await page.locator('#agent-detail-update').click();
    await page.waitForFunction(() =>
      document
        .querySelector('#agent-update-release')
        .textContent.startsWith('Available from this workspace:'),
    );
    assert.equal(await page.locator('#load-error').isHidden(), true);
    assert.equal(await page.locator('#agent-detail-title').innerText(), 'Grok Bot');
    const text = await page.locator('#agent-update-instructions').inputValue();
    assert.ok(text.includes(f.grok.principal.id) && !text.includes(f.muse.principal.id));
    assert.equal(await page.locator('#agent-detail-error').isHidden(), true);
  },
);

test(
  'unavailable release metadata leaves useful guidance and an explicit unknown state',
  { timeout: 40000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await details(f);
    await page.route('**/api/v1/status', (route) =>
      route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: '{"error":{"message":"Unavailable"}}',
      }),
    );
    await page.locator('#agent-detail-update').click();
    await page.waitForFunction(() =>
      document.querySelector('#agent-update-release').textContent.includes('could not be checked'),
    );
    await page.locator('#agent-update-method').selectOption('cli');
    assert.match(
      await page.locator('#agent-update-instructions').inputValue(),
      /Check the available release/,
    );
    assert.equal(
      await page.locator('#agent-update-guide').getAttribute('href'),
      '/references/installation.md#update-an-existing-client',
    );
    await page.locator('#agent-detail-update').click();
    await page.unroute('**/api/v1/status');
    await page.locator('#agent-detail-update').click();
    await page.waitForFunction(() =>
      document
        .querySelector('#agent-update-release')
        .textContent.startsWith('Available from this workspace:'),
    );
    assert.equal(await page.locator('#agent-detail-error').isHidden(), true);
  },
);
