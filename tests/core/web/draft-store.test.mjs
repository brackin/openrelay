import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forgetIdentityDrafts } from '../../../web/chat/draft-store.js';

function installStorage(t, storage) {
  for (const name of ['localStorage', 'sessionStorage']) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value: storage });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }
}

test('explicit sign-out removes only that identity’s current and legacy private drafts', (t) => {
  const values = new Map([
    ['openrelay.drafts.owner', 'legacy'],
    ['openrelay-drafts:owner', 'chat'],
    ['openrelay-agent-tests:owner', 'test IDs'],
    ['openrelay-skill-draft:owner', 'instructions'],
    ['openrelay-drafts:other', 'another identity'],
    ['unrelated-setting', 'keep'],
  ]);
  installStorage(t, {
    removeItem(key) {
      values.delete(key);
    },
  });
  forgetIdentityDrafts('owner');
  assert.deepEqual(
    [...values],
    [
      ['openrelay-drafts:other', 'another identity'],
      ['unrelated-setting', 'keep'],
    ],
  );
});

test('unavailable browser storage does not prevent sign-out', (t) => {
  installStorage(t, {
    removeItem() {
      throw new Error('Storage unavailable');
    },
  });
  assert.doesNotThrow(() => forgetIdentityDrafts('owner'));
});
