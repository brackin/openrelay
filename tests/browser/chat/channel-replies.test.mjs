import assert from 'node:assert/strict';
import {
  browserTest,
  holdRequest,
  topicButton,
  waitForAppIdle,
} from '../../helpers/native-browser.mjs';
import { sendWithEnter } from '../../helpers/chat-browser.mjs';

browserTest(
  'a Team reply appears while prior receipts and an older topic count are still pending',
  async ({ page, start, send, muse, team }) => {
    await start();
    const prefix = '/api/v1/threads/' + team.id;
    const receipts = await holdRequest(page, (url) => url.pathname === prefix + '/receipts');
    const counts = await holdRequest(page, (url) => url.pathname === prefix + '/topics/status', {
      afterFetch: true,
    });
    try {
      await page.locator('#main-message').fill('Can someone review?');
      const sent = await sendWithEnter(page, '#main-message');
      const pending = await receipts.requested;
      const older = await counts.requested;
      assert.equal((await older.json()).items.find((item) => item.id === sent.id).reply_count, 0);
      await send(muse, 'Reviewed.', { reply_to: sent.id });
      const label = topicButton(page, sent).locator('.reply-count-label');
      await topicButton(page, sent)
        .getByText('1 reply', { exact: true })
        .waitFor({ timeout: 5000 });
      counts.release();
      await waitForAppIdle(page, pending);
      assert.equal(await label.innerText(), '1 reply');
    } finally {
      counts.release();
      receipts.release();
    }
  },
);

browserTest(
  'an unrelated Team post does not stop recovery before the sent topic receives a reply',
  async ({ page, start, send, muse, grok }) => {
    const now = Date.now();
    await page.clock.install({ time: new Date(now) });
    await page.clock.pauseAt(new Date(now + 5000));
    // Keep the stream healthy but discard its changes, as a buffering proxy might.
    await page.addInitScript(() => {
      window.EventSource = class extends EventSource {
        addEventListener(event, listener, options) {
          if (event !== 'change') super.addEventListener(event, listener, options);
        }
      };
    });
    const advance = async () => {
      await page.clock.fastForward(2500);
      await waitForAppIdle(page);
    };
    await start();
    await advance();
    await page.locator('#main-message').fill('Check the figures?');
    const sent = await sendWithEnter(page, '#main-message');
    await waitForAppIdle(page);
    const other = await send(grok, 'Unrelated announcement');
    await advance();
    await topicButton(page, other).waitFor();
    await send(muse, 'Checked.', { reply_to: sent.id });
    await advance();
    assert.equal(
      await topicButton(page, sent).locator('.reply-count-label').innerText(),
      '1 reply',
    );
    // Let the already scheduled check observe the updated count. Wait for
    // that request before measuring the slower group follow-up interval.
    const observed = page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/v1/browser/changes',
    );
    await advance();
    await observed;
    await waitForAppIdle(page);
    let polls = 0;
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/v1/browser/changes') polls++;
    });
    await advance();
    assert.equal(polls, 0);
  },
);
