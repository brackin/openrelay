import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { absorbPeople, absorbThread, recipients, title } from '../../../web/chat/chat-people.js';
import { avatarIcon } from '../../../web/chat/conversation-view.js';
test('unset and reset avatars use initials regardless of the agent name', () => {
  for (const name of [
    'Muse',
    'Muse personal',
    'Grok Bot',
    'Grog',
    'Dots',
    'Atlas',
    'Codex',
    'Dot',
  ]) {
    assert.equal(avatarIcon({ name }), null, name + ' defaults to initials');
    assert.equal(avatarIcon({ name, avatar: null }), null, name + ' can reset to initials');
  }
  assert.equal(avatarIcon({}), null);
});

test('explicit presets and uploaded avatars remain available', () => {
  for (const preset of ['dots', 'grok', 'muse']) {
    assert.equal(
      avatarIcon({ name: 'Atlas', avatar: 'preset:' + preset }),
      '/avatars/' + preset + '.svg',
    );
  }
  const upload = 'data:image/png;base64,aW1hZ2U=';
  assert.equal(avatarIcon({ name: 'Muse', avatar: upload }), upload);
  assert.equal(avatarIcon({ name: 'Muse', avatar: 'preset:missing' }), null);
});

test('built-in icons are tidy square vector tiles', async () => {
  for (const preset of ['dots', 'grok', 'muse']) {
    const svg = await readFile(resolve('public/avatars', preset + '.svg'), 'utf8');
    assert.match(svg, /viewBox="0 0 80 80"/, preset);
    // Marks are drawn, never typed, so they stay crisp in every font; nothing loads from elsewhere.
    assert.doesNotMatch(svg, /<text|<script|<image|href=|url\((?!#)/, preset);
  }
});

test('a late conversation roster cannot restore a previous name, icon or inactive recipient', () => {
  const me = { id: 'human', name: 'Owner' };
  const state = { me, people: new Map(), threads: new Map() };
  const old = {
    id: 'agent',
    name: 'Earlier',
    kind: 'agent',
    avatar: 'preset:muse',
    active: 1,
    revision: 0,
  };
  const current = { ...old, name: 'New name', avatar: null, active: 0, revision: 1 };
  const dm = { id: 'private', kind: 'direct', members: [me, old] };
  absorbPeople(state, [current]);
  absorbThread(state, dm);
  absorbThread(state, {
    ...dm,
    members: undefined,
    participants: [me, { id: old.id, name: old.name, avatar: old.avatar }],
  });
  assert.deepEqual(state.people.get(old.id), current);
  assert.equal(title(state, dm), current.name);
  assert.deepEqual(recipients(state, dm), []);
  absorbPeople(state, [{ ...current, active: 1, revision: 2 }]);
  assert.deepEqual(
    recipients(state, dm).map((p) => p.name),
    [current.name],
  );
});
