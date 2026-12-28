import assert from 'node:assert/strict';
import { test } from 'node:test';
import { holdRequest, nativeBrowserFixture } from '../../helpers/native-browser.mjs';

const tablet = (t) =>
  nativeBrowserFixture(t, {
    pageOptions: { hasTouch: true, viewport: { width: 1024, height: 768 } },
  });

async function checkTabletFields(page, ...selectors) {
  assert.equal(await page.locator('link[rel="manifest"]').count(), 1);
  for (const selector of selectors) {
    const size = await page
      .locator(selector)
      .evaluate((node) => parseFloat(getComputedStyle(node).fontSize));
    assert.ok(size >= 16, `${selector} is ${size}px`);
  }
}

test('opening chat on a tablet preserves the sidebar width and a full-size home link', async (t) => {
  const { page, base, signIn } = await tablet(t);
  await signIn();
  const me = await holdRequest(page, '**/api/v1/me');
  t.after(me.release);
  await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
  await me.requested;
  const placeholder = await page.locator('.skeleton-main').boundingBox();
  me.release();
  await page.locator('#sidebar').waitFor();
  await checkTabletFields(page, '#search-input');
  const transcript = await page.locator('.conversation').boundingBox();
  assert.equal(placeholder.x, transcript.x);
  assert.ok((await page.locator('#sidebar .brand').boundingBox()).height >= 44);
});

test('archived agents and diagnostics keep full touch targets on phones and tablets', async (t) => {
  const { page, base, muse, signIn } = await tablet(t);
  await signIn();
  const archived = await page.request.patch(base + '/api/v1/principals/' + muse.principal.id, {
    headers: { Origin: base },
    data: { archived: true },
  });
  assert.equal(archived.status(), 200);
  await page.goto(base + '/agents.html');
  await checkTabletFields(page, '#mailbox-search', '#skill-instructions');
  for (const width of [320, 1024]) {
    await page.setViewportSize({ width, height: 768 });
    const show = page.locator('.show-archived');
    await show.waitFor();
    assert.ok((await show.boundingBox()).height >= 44, `Show archived at ${width}px`);
    await page.getByRole('link', { name: 'Connection diagnostics' }).tap();
    const hide = page.getByRole('link', { name: 'Hide diagnostics' });
    await hide.waitFor();
    const count = page.locator('#agent-list .agent-activity').first();
    await count.waitFor();
    assert.match(await count.innerText(), /0 waiting/);
    assert.ok((await hide.boundingBox()).height >= 44, `Hide diagnostics at ${width}px`);
    await hide.tap();
  }
});
