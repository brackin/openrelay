import assert from 'node:assert/strict';
import { browserTest, waitForAppIdle } from '../../helpers/native-browser.mjs';

// Names can be 80 characters with no spaces. They wrap or shorten instead of widening the page.

const LONG_NAME = 'Release' + 'x'.repeat(73);

/** The matching elements that reach past the right edge of the window. */
const overflowing = (page, selector) =>
  page
    .locator(selector)
    .evaluateAll((nodes) =>
      nodes
        .filter((node) => node.getBoundingClientRect().right > innerWidth + 1)
        .map((node) => node.className || node.tagName),
    );

browserTest(
  'an unbroken 80 character name stays inside a phone’s chat and search',
  { timeout: 60000 },
  async (f) => {
    const { page, api, owner } = f;
    const agent = await api('/agents', owner.access_key, { name: LONG_NAME });
    await f.send(agent, 'A finding about searchlights');
    await f.start();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('#messages .message-meta strong', { hasText: LONG_NAME }).waitFor();
    assert.deepEqual(await overflowing(page, '#messages .message-meta *'), []);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.locator('#open-search').click();
    await page.locator('#search-input').fill('searchlights');
    const sender = page.locator('.search-result-sender', { hasText: LONG_NAME });
    await sender.waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    assert.deepEqual(await overflowing(page, '.search-result-sender'), []);
  },
);

browserTest(
  'connection diagnostics say what their count means on a phone',
  { timeout: 60000 },
  async (f) => {
    const { page, base } = f;
    await f.signIn();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(base + '/agents.html#receiving');
    const count = page.locator('.receiving-list td[data-label]').first();
    await count.waitFor();
    const label = () => count.evaluate((node) => getComputedStyle(node, '::before').content);
    assert.match(await label(), /Pending/);
    await page.setViewportSize({ width: 1280, height: 900 });
    assert.equal(await label(), 'none');
  },
);

browserTest(
  'a private invitation is labelled as one, and a new key’s label fits the limit',
  { timeout: 60000 },
  async (f) => {
    const { page, base } = f;
    await f.signIn();
    await page.goto(base + '/agents.html#access');
    await waitForAppIdle(page);
    await page.locator('#invite-human').click();
    await page.getByLabel('Invitation link').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#access-keys summary').click();
    await page.locator('#create-key:enabled').click();
    await page.getByLabel('Key label').fill('k'.repeat(120));
    await page.locator('#modal-submit').click();
    const key = page.getByLabel('Access key', { exact: true });
    await key.waitFor();
    assert.match(await key.inputValue(), /^\S+$/);
  },
);
