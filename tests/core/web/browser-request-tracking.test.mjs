import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { trackRequests, waitForAppIdle } from '../../helpers/native-browser.mjs';

function pageFixture() {
  const page = new EventEmitter(),
    frame = {};
  page.mainFrame = () => frame;
  trackRequests(page);
  const request = (path, { navigation = false, main = true } = {}) => ({
    url: () => 'https://openrelay.test' + path,
    resourceType: () => (navigation ? 'document' : 'fetch'),
    isNavigationRequest: () => navigation,
    frame: () => (main ? frame : {}),
  });
  return { page, request };
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('app idle replaces old-document work on reload but still waits for the new document APIs', async () => {
  const { page, request } = pageFixture();
  const abandoned = request('/api/v1/browser/unread');
  page.emit('request', abandoned);
  // Deliberately never emit a terminal event for the old-document request.
  const document = request('/', { navigation: true }),
    current = request('/api/v1/browser/unread');
  page.emit('request', document);
  page.emit('request', current);
  page.emit('requestfinished', document);
  let complete = false;
  const idle = waitForAppIdle(page).then(() => {
    complete = true;
  });
  await delay(550);
  assert.equal(complete, false, 'current-document requests must remain tracked');
  page.emit('requestfinished', current);
  await idle;
  assert.equal(complete, true, 'a missing old-document terminal event cannot block the new page');
});

test('hash navigation and child-frame navigation preserve pending main-document work', async () => {
  const { page, request } = pageFixture(),
    unread = request('/api/v1/browser/unread');
  page.emit('request', unread);
  page.emit('framenavigated', page.mainFrame()); // Same-document hash navigation.
  const child = request('/frame', { navigation: true, main: false });
  page.emit('request', child);
  page.emit('requestfinished', child);
  let complete = false;
  const idle = waitForAppIdle(page).then(() => {
    complete = true;
  });
  await delay(550);
  assert.equal(complete, false, 'same-document and child navigation cannot discard pending work');
  page.emit('requestfinished', unread);
  await idle;
});

test('document commit drops late departing-page fetches but retains new-page work', async () => {
  const { page, request } = pageFixture();
  const document = request('/', { navigation: true });
  page.emit('request', document);
  // This fetch starts after reload begins and is abandoned at commit without
  // requestfailed/requestfinished, as Chromium sometimes reports on fast reloads.
  page.emit('request', request('/api/v1/browser/unread'));
  page.emit('framenavigated', page.mainFrame());
  const current = request('/api/v1/browser/notifications');
  page.emit('request', current);
  let complete = false;
  const idle = waitForAppIdle(page).then(() => {
    complete = true;
  });
  page.emit('requestfinished', current);
  await delay(550);
  assert.equal(complete, false, 'the committed document is still loading');
  page.emit('requestfinished', document);
  await idle;
  assert.equal(complete, true, 'the abandoned fetch cannot block the replacement page');
});

test('a failed navigation cannot let a later hash change discard active work', async () => {
  const { page, request } = pageFixture();
  const document = request('/', { navigation: true });
  page.emit('request', document);
  page.emit('requestfailed', document);
  const current = request('/api/v1/browser/unread');
  page.emit('request', current);
  page.emit('framenavigated', page.mainFrame());
  let complete = false;
  const idle = waitForAppIdle(page).then(() => {
    complete = true;
  });
  await delay(550);
  assert.equal(complete, false, 'failed document navigation does not authorize a later reset');
  page.emit('requestfinished', current);
  await idle;
});
