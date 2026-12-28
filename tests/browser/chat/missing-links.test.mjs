import { seedProjectChannel } from '../../helpers/project-channel.mjs';
import assert from 'node:assert/strict';
import { browserTest, waitForAppIdle } from '../../helpers/native-browser.mjs';

// A link can name a conversation or thread that was deleted, or was never there.

const openHash = (page, hash) => page.evaluate((value) => (location.hash = value), hash);

browserTest(
  'a link to a conversation that isn’t there says so and shows Team',
  { timeout: 60000 },
  async (f) => {
    const { page, base } = f;
    await page.clock.install();
    await f.send(f.muse, 'Hello from Team');
    const greeting = page.locator('#messages .message-text', { hasText: 'Hello from Team' });
    await f.signIn();
    for (const id of ['thr_missing', 'thr_direct_missing']) {
      await page.goto(`${base}/?from=${id}#thread=${id}`);
      await greeting.waitFor();
      assert.equal(await page.locator('#thread-title').textContent(), 'Team');
      assert.doesNotMatch(new URL(page.url()).hash, /missing/);
    }
    await openHash(page, 'thread=thr_gone');
    await page.locator('#workspace-error-text', { hasText: /not found/i }).waitFor();
    await greeting.waitFor();
    assert.equal(await page.locator('#thread-title').textContent(), 'Team');
    // The next sync succeeds, so the message goes and arrivals show again.
    await f.send(f.muse, 'Still talking');
    await page.locator('#messages .message-text', { hasText: 'Still talking' }).waitFor();
    await waitForAppIdle(page);
    await page.clock.fastForward(4100);
    await page.locator('#workspace-error').waitFor({ state: 'hidden' });
  },
);

browserTest(
  'a link to a thread that isn’t in its conversation closes the panel and says so',
  { timeout: 60000 },
  async (f) => {
    seedProjectChannel(f.app.database);
    const { page, team } = f;
    const elsewhere = await f.send(f.muse, 'A Projects thread', {
      thread_id: 'thr_channel_projects',
    });
    await f.send(f.grok, 'Its reply', {
      thread_id: 'thr_channel_projects',
      reply_to: elsewhere.id,
    });
    await page.clock.install();
    await f.send(f.muse, 'Hello from Team');
    await f.start();
    for (const topic of ['msg_missing', elsewhere.id]) {
      await openHash(page, `thread=${team.id}&topic=${topic}`);
      await page.locator('#workspace-error-text', { hasText: 'couldn’t be found' }).waitFor();
      assert.equal(await page.locator('#topic-panel').isHidden(), true);
      assert.doesNotMatch(new URL(page.url()).hash, /topic/);
      await f.send(f.muse, 'After ' + topic);
      await page.locator('#messages .message-text', { hasText: 'After ' + topic }).waitFor();
      await waitForAppIdle(page);
      await page.clock.fastForward(4100);
      await page.locator('#workspace-error').waitFor({ state: 'hidden' });
    }
  },
);

browserTest(
  'Team says so when its first page fails, instead of showing placeholders',
  { timeout: 60000 },
  async (f) => {
    const { page, base } = f;
    await page.clock.install();
    await f.send(f.muse, 'Hello from Team');
    await f.signIn();
    let failing = true;
    await page.route('**/api/v1/**', (route) =>
      failing && /\/(changes|team)$/.test(new URL(route.request().url()).pathname)
        ? route.fulfill({ status: 503, json: { error: { message: 'Down for a moment' } } })
        : route.fallback(),
    );
    await page.goto(base + '/');
    await page.locator('#workspace-error-text', { hasText: 'Down for a moment' }).waitFor();
    await page.locator('#history-status', { hasText: 'Messages couldn’t be loaded' }).waitFor();
    failing = false;
    await page.clock.fastForward(4100);
    await page.locator('#messages .message-text', { hasText: 'Hello from Team' }).waitFor();
  },
);
