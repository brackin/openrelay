import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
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
    // A full-bleed 80 tile: the avatar's own radius rounds it, so it matches every other avatar.
    assert.match(
      svg,
      /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 80 80"><(?:defs>.*?<\/defs><)?rect width="80" height="80" fill="[^"]+"\/>/,
      preset,
    );
    // Marks are drawn, never typed, so they stay crisp in every font; nothing loads from elsewhere.
    assert.doesNotMatch(svg, /<text|<script|<image|href=|url\((?!#)/, preset);
  }
  // Light tiles (Muse, Grok Bot's head) keep their shape on white through an inset hairline.
  const css = await readFile(resolve('web/styles/design-system.css'), 'utf8');
  assert.match(
    css,
    /\.avatar:has\(> img\) \{[^}]*outline:\s+1px solid var\(--line-hairline\);\s+outline-offset:\s+-1px;/,
  );
});
