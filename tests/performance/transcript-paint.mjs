// Measure forced style and layout work in a real chat view using a fixed number of DOM mutations.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture, waitForAppIdle } from '../helpers/native-browser.mjs';
import { buildTestAssets } from '../helpers/frontend.mjs';

test('transcript style and layout cost', { timeout: 120000 }, async (t) => {
  const f = await nativeBrowserFixture(t, { assetsDirectory: await buildTestAssets(t) });
  const { page } = f;
  for (let i = 1; i <= 90; i++)
    await f.send(i % 2 ? f.owner.access_key : f.muse.token.token, 'Fixture update ' + i, {
      thread_id: f.team.id,
    });
  await f.start();
  for (let k = 1; k <= 2; k++) {
    await page.locator('#more-messages').click();
    await waitForAppIdle(page);
  }
  assert.equal(await page.locator('#messages > .topic-entry').count(), 90);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 850 });
    await waitForAppIdle(page);
    const cost = await page.evaluate(() => {
      const jump = document.querySelector('#jump-latest'),
        list = document.querySelector('#messages'),
        side = document.querySelector('#dm-list'),
        meta = list.querySelector('.message-meta');
      const label = document.createElement('span');
      label.className = 'new-message-label sr-only';
      label.textContent = 'New message. ';
      const row = document.createElement('span');
      row.className = 'thread-item';
      row.textContent = 'Test thread';
      const style = () => document.body.offsetHeight;
      const initial = jump.hidden;
      const ops = {
        latest: () => {
          jump.hidden = !jump.hidden;
        },
        sidebar: () => {
          if (row.parentNode) row.remove();
          else side.append(row);
        },
        label: () => {
          if (label.parentNode) label.remove();
          else meta.prepend(label);
        },
      };
      const results = {};
      for (const [name, act] of Object.entries(ops)) {
        const runs = [];
        for (let round = 0; round < 6; round++) {
          style();
          const start = performance.now();
          for (let index = 0; index < 40; index++) {
            act();
            style();
          }
          runs.push((performance.now() - start) / 40);
        }
        results[name] = runs.slice(1).sort((a, b) => a - b)[2];
      }
      jump.hidden = initial;
      return results;
    });
    t.diagnostic(JSON.stringify({ width, cost }));
  }
});
