import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { nativeBrowserFixture, trackRequests } from '../../helpers/native-browser.mjs';

test('browser launch failure leaves no server to clean up', async () => {
  const failure = new Error('Chromium unavailable');
  const fixture = { after: () => assert.fail('Registered resources before browser launch') };
  await assert.rejects(
    nativeBrowserFixture(fixture, { launch: () => Promise.reject(failure) }),
    failure,
  );
});

function pageFixture() {
  const page = new EventEmitter(),
    frame = {};
  page.mainFrame = () => frame;
  const active = trackRequests(page);
  const request = (path, { navigation = false, main = true } = {}) => ({
    url: () => 'https://openrelay.test' + path,
    resourceType: () => (navigation ? 'document' : 'fetch'),
    isNavigationRequest: () => navigation,
    frame: () => (main ? frame : {}),
  });
  return { page, request, active };
}
test('hash navigation and child-frame navigation preserve pending main-document work', () => {
  const { page, request, active } = pageFixture(),
    unread = request('/api/v1/browser/unread');
  page.emit('request', unread);
  page.emit('framenavigated', page.mainFrame()); // Same-document hash navigation.
  const child = request('/frame', { navigation: true, main: false });
  page.emit('request', child);
  page.emit('requestfinished', child);
  assert.deepEqual([...active], [unread]);
});

test('document commit drops late departing-page fetches but retains new-page work', () => {
  const { page, request, active } = pageFixture();
  page.emit('request', request('/api/v1/browser/unread'));
  const document = request('/', { navigation: true });
  page.emit('request', document);
  assert.deepEqual([...active], [document], 'navigation drops abandoned requests');
  // This fetch starts after reload begins and is abandoned at commit without
  // requestfailed/requestfinished, as Chromium sometimes reports on fast reloads.
  page.emit('request', request('/api/v1/browser/unread'));
  page.emit('framenavigated', page.mainFrame());
  const current = request('/api/v1/browser/notifications');
  page.emit('request', current);
  assert.deepEqual([...active], [document, current]);
  page.emit('requestfinished', document);
  assert.deepEqual([...active], [current]);
});

test('a failed navigation cannot let a later hash change discard active work', () => {
  const { page, request, active } = pageFixture();
  const document = request('/', { navigation: true });
  page.emit('request', document);
  page.emit('requestfailed', document);
  const current = request('/api/v1/browser/unread');
  page.emit('request', current);
  page.emit('framenavigated', page.mainFrame());
  assert.deepEqual([...active], [current]);
});
