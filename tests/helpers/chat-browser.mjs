import assert from 'node:assert/strict';
import { nativeBrowserFixture } from './native-browser.mjs';

export async function randomChannelFixture(t) {
  const f = await nativeBrowserFixture(t);
  await f.start();
  await f.page.locator('#random-link').click();
  await f.page.waitForFunction(
    () => document.querySelector('#thread-title').textContent === 'Random',
  );
  return f;
}

export async function sendWithEnter(page, selector) {
  const response = page.waitForResponse(messagePosted);
  await page.locator(selector).press('Enter');
  const result = await response;
  assert.equal(result.status(), 201);
  await page.waitForFunction((selector) => document.querySelector(selector).value === '', selector);
  return (await result.json()).message;
}

export function wakeRecipients(f, message) {
  return f.app.database
    .prepare(
      'SELECT recipient_id FROM deliveries WHERE message_seq=? AND wake_requested=1 ORDER BY recipient_id',
    )
    .all(message.seq)
    .map((row) => row.recipient_id);
}

export async function unread(f) {
  const response = await f.page.request.get(f.base + '/api/v1/browser/unread');
  assert.equal(response.status(), 200);
  return (await response.json()).conversations;
}

export async function waitForUnread(f, predicate, message) {
  const deadline = Date.now() + 8000;
  let value;
  do {
    value = await unread(f);
    if (predicate(value)) return;
    await new Promise((done) => setTimeout(done, 100));
  } while (Date.now() < deadline);
  assert.fail(message + ': ' + JSON.stringify(value));
}

export const messagePosted = (response) =>
  response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/v1/messages';

export async function savedDrafts(page, owner) {
  return new Map(
    await page.evaluate(
      (id) => JSON.parse(sessionStorage.getItem('openrelay-drafts:' + id) || '[]'),
      owner.principal.id,
    ),
  );
}
