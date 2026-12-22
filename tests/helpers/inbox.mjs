import assert from 'node:assert/strict';

export const row = (page, message) =>
  page.locator(`.inbox-item[data-inbox-message="${message.id}"]`);
export async function open(page) {
  await page.locator('#inbox-link').click();
  await page.locator('#inbox-panel').waitFor({ state: 'visible' });
  await page.waitForFunction(
    () => document.querySelector('.inbox-list').getAttribute('aria-busy') === 'false',
  );
}
export async function feed(f) {
  const response = await f.page.request.get(f.base + '/api/v1/browser/notifications?limit=100');
  assert.equal(response.status(), 200);
  return response.json();
}
export async function refresh(page, count) {
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForFunction(
    (count) =>
      document.querySelector('#inbox-link').getAttribute('aria-label') ===
      (count ? `Inbox, ${count} unread` : 'Inbox'),
    count,
  );
}
export async function untilFeed(f, predicate) {
  const deadline = Date.now() + 8000;
  let current;
  do {
    current = await feed(f);
    if (predicate(current)) return current;
    await new Promise((done) => setTimeout(done, 80));
  } while (Date.now() < deadline);
  assert.fail('Notification state did not settle: ' + JSON.stringify(current));
}

// Let another message arrive between clicking Mark all read and the server applying it.
export async function holdMarkRead(page) {
  const sent = Promise.withResolvers(),
    held = Promise.withResolvers();
  await page.route(
    '**/api/v1/browser/notifications/read',
    async (route) => {
      sent.resolve(route.request().postDataJSON());
      await held.promise;
      await route.continue();
    },
    { times: 1 },
  );
  return { sent: sent.promise, release: held.resolve };
}
