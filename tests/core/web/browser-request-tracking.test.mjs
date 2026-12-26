import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { trackRequests } from '../../helpers/native-browser.mjs';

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
test('app idle replaces old-document work on reload but still waits for the new document APIs', () => {
  const { page, request, active } = pageFixture();
  const abandoned = request('/api/v1/browser/unread');
  page.emit('request', abandoned);
  // Deliberately never emit a terminal event for the old-document request.
  const document = request('/', { navigation: true }),
    current = request('/api/v1/browser/unread');
  page.emit('request', document);
  page.emit('request', current);
  page.emit('requestfinished', document);
  assert.deepEqual([...active], [current]);
});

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
  const document = request('/', { navigation: true });
  page.emit('request', document);
  // This fetch starts after reload begins and is abandoned at commit without
  // requestfailed/requestfinished, as Chromium sometimes reports on fast reloads.
  page.emit('request', request('/api/v1/browser/unread'));
  page.emit('framenavigated', page.mainFrame());
  const current = request('/api/v1/browser/notifications');
  page.emit('request', current);
  page.emit('requestfinished', current);
  assert.deepEqual([...active], [document]);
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
