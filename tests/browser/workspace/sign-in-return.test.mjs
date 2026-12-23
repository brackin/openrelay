import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture } from '../../helpers/native-browser.mjs';

test('a page that keeps rejecting a valid session stops on the sign-in form instead of looping', async (t) => {
  const f = await nativeBrowserFixture(t),
    { page } = f;
  await f.start();
  // /me still accepts the session, but Chat's own history request always answers 401.
  await page.route('**/api/v1/team**', (route) =>
    route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'unauthorized', message: 'Sign in again.' } }),
    }),
  );
  let chatVisits = 0;
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame() && new URL(frame.url()).pathname === '/') chatVisits++;
  });
  await page.goto(f.base + '/');
  await page.waitForFunction(() =>
    document.querySelector('#auth-error')?.textContent.includes('could not open with this session'),
  );
  assert.equal(new URL(page.url()).pathname, '/manage.html');
  assert.equal(await page.locator('#auth-form').isVisible(), true);
  assert.equal(chatVisits, 2, 'Chat opens once, returns once after sign-in, then the loop stops');
});

test('a signed-out chat checks initialization only on the sign-in page', async (t) => {
  const { page, base } = await nativeBrowserFixture(t);
  const checks = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/v1/status')
      checks.push(new URL(request.frame().url()).pathname);
  });
  await page.goto(base + '/');
  await page.locator('#auth-form').waitFor();
  assert.deepEqual(checks, ['/manage.html']);
});
