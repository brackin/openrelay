import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadDrafts, saveDrafts, switchReplyDraft } from '../../../web/chat/chat-drafts.js';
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
    ['openrelay-credential-requests:owner', 'operation IDs'],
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

const ownerKey = 'openrelay-drafts:owner';
const parked = Array.from({ length: 8 }, (_, i) => [
  'topic:root' + i,
  { text: 'Parked '.repeat(1500) + i, targets: ['reader'] },
]);

function draftFixture(t, entries) {
  const writes = [];
  const storage = {
    [ownerKey]: JSON.stringify(entries),
    getItem(key) {
      return this[key] ?? null;
    },
    setItem(key, value) {
      writes.push([key, value]);
      this[key] = value;
    },
    removeItem(key) {
      delete this[key];
    },
  };
  installStorage(t, storage);
  const state = { me: { id: 'owner' } };
  return { storage, state, writes };
}

test('small drafts use one array write, then only the edited conversation is serialized', (t) => {
  const { state, writes, storage } = draftFixture(t, []);
  loadDrafts(state);
  const main = 'thread:team';
  state.drafts.set(main, { text: 'First', targets: [] });
  writes.length = 0;
  saveDrafts(state, main);
  assert.deepEqual(writes, [[ownerKey, JSON.stringify([...state.drafts])]]);
  for (const [key, value] of parked) state.drafts.set(key, { ...value });
  saveDrafts(state);
  loadDrafts(state);
  const other = state.drafts.get('topic:root1');
  other.toJSON = () => assert.fail('typing serialized a parked draft');
  writes.length = 0;
  state.drafts.get(main).text += ' edit';
  saveDrafts(state, main);
  assert.equal(writes.length, 1);
  assert.ok(writes[0][1].length < 200);
  loadDrafts(state);
  assert.equal(state.drafts.get(main).text, 'First edit');
  assert.deepEqual(state.drafts.get('topic:root1'), parked[1][1]);
  state.drafts.get(main).text = '';
  saveDrafts(state, main);
  state.drafts.delete('topic:root1');
  saveDrafts(state);
  loadDrafts(state);
  assert.ok(!state.drafts.has(main) && !state.drafts.has('topic:root1'));
  assert.equal(state.drafts.size, parked.length - 1);

  state.me = { id: 'owner:two' };
  loadDrafts(state);
  assert.equal(state.drafts.size, 0);
  state.drafts = new Map(parked);
  saveDrafts(state);
  forgetIdentityDrafts('owner');
  loadDrafts(state);
  assert.deepEqual(state.drafts, new Map(parked));
  forgetIdentityDrafts(state.me.id);
  assert.equal(Object.keys(storage).filter((key) => key.startsWith('openrelay')).length, 0);
});

test('a reply switch saves its parent, recipients and parked root together, or neither on quota failure', (t) => {
  const { storage, state, writes } = draftFixture(t, parked);
  const key = 'topic:root0';
  const anchor = { id: 'parent', sender_id: 'reader' };
  loadDrafts(state);
  switchReplyDraft(state, key, anchor);
  writes.length = 0;
  saveDrafts(state, key);
  assert.equal(writes.length, 1);
  loadDrafts(state);
  assert.deepEqual(state.drafts.get(key).anchor, anchor);
  Object.assign(state.drafts.get(key), {
    text: 'Answer',
    manual: true,
    targets: ['reader'],
    expected: ['reader'],
  });
  const { setItem } = storage;
  storage.setItem = () => {
    throw new DOMException('Full', 'QuotaExceededError');
  };
  saveDrafts(state, key);
  assert.equal(state.drafts.get(key).text, 'Answer');
  storage.setItem = setItem;
  state.drafts.set('thread:team', { text: 'A different composer', targets: [] });
  saveDrafts(state, 'thread:team');
  switchReplyDraft(state, key);
  storage.setItem = () => {
    throw new DOMException('Full', 'QuotaExceededError');
  };
  saveDrafts(state, key);
  storage.setItem = setItem;
  loadDrafts(state);
  assert.deepEqual(state.drafts.get(key), {
    text: 'Answer',
    anchor,
    manual: true,
    targets: ['reader'],
    expected: ['reader'],
  });
  switchReplyDraft(state, key);
  assert.deepEqual(state.drafts.get(key), parked[0][1]);
  saveDrafts(state, key);
  loadDrafts(state);
  assert.equal(state.drafts.get(key + ':parent').text, 'Answer');
  assert.ok(!state.drafts.has(key + ':root'));
});

test('a failed or interrupted split leaves the last committed array authoritative', (t) => {
  const { storage, state, writes } = draftFixture(t, parked);
  const { setItem } = storage;
  let interrupted;
  storage.setItem = function (key, value) {
    if (writes.length === 2 && key !== ownerKey) {
      interrupted = { ...this };
      throw new DOMException('Full', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  };
  loadDrafts(state);
  assert.ok(interrupted);
  assert.deepEqual(
    Object.keys(storage).filter((key) => key.startsWith('openrelay')),
    [ownerKey],
  );
  writes.length = 0;
  state.drafts.get('topic:root0').text = 'Newer';
  saveDrafts(state, 'topic:root0');
  assert.equal(writes.length, 1);
  assert.equal(new Map(JSON.parse(storage[ownerKey])).get('topic:root0').text, 'Newer');

  // A partially staged edit must not be restored from a failed migration.
  Object.assign(storage, interrupted, { setItem });
  const raw = JSON.parse(storage[ownerKey]);
  raw[0][1].text = 'Last committed version';
  storage[ownerKey] = JSON.stringify(raw);
  loadDrafts(state);
  loadDrafts(state);
  assert.deepEqual(state.drafts, new Map(raw));
});
