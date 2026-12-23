import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture } from '../../helpers/native-browser.mjs';

test('browser launch failure leaves no server to clean up', async () => {
  const failure = new Error('Chromium unavailable');
  const fixture = { after: () => assert.fail('Registered resources before browser launch') };
  await assert.rejects(
    nativeBrowserFixture(fixture, { launch: () => Promise.reject(failure) }),
    failure,
  );
});
