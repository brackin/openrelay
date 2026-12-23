import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { nativeBrowserFixture as fixture } from '../../helpers/native-browser.mjs';
import { proofDirectory } from '../../helpers/browser.mjs';

const dates = {
  old: {
    iso: '2025-09-12T22:47:00.000Z',
    time: '3:47 PM',
    date: /September 12, 2025/,
    zone: /PDT|Pacific Daylight Time|GMT-7/,
  },
  today: {
    iso: '2026-11-19T17:05:00.000Z',
    time: '9:05 AM',
    date: /November 19, 2026/,
    zone: /PST|Pacific Standard Time|GMT-8/,
  },
};

async function assertTime(page, scope, message, date) {
  const time = page.locator(`${scope} .message[data-message="${message.id}"] .message-meta time`);
  await time.waitFor({ state: 'visible' });
  assert.equal(
    (await time.innerText()).replace(/[\u00a0\u202f]/g, ' '),
    date.time,
    `${scope}: older messages also show time of day`,
  );
  assert.equal(await time.getAttribute('datetime'), date.iso);
  const title = await time.getAttribute('title');
  assert.match(title, date.date);
  assert.match(title, date.zone);
  assert.match(title, /(?:3:47|9:05):00/);
  assert.equal(
    await time.getAttribute('aria-label'),
    title,
    'the full date and timezone are accessible without hover',
  );
}

test(
  'Team, Random and DM roots and replies show time of day for both historical and same-day messages',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, muse, owner, app } = f;
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setTimezoneOverride', { timezoneId: 'America/Los_Angeles' });
    await cdp.send('Emulation.setLocaleOverride', { locale: 'en-US' });
    await page.clock.setFixedTime(new Date('2026-11-19T20:00:00.000Z'));
    await f.api('/channels', owner.access_key);
    const conversations = [];
    for (const [name, destination] of [
      ['Team', { thread_id: 'thr_team' }],
      ['Random', { thread_id: 'thr_random' }],
      ['Muse', { to: [owner.principal.id] }],
    ]) {
      const historical = await f.send(muse.token.token, name + ' historical root.', destination);
      const recent = await f.send(muse.token.token, name + ' current root.', {
        thread_id: historical.thread_id,
      });
      const oldReply = await f.send(muse.token.token, name + ' historical reply.', {
        thread_id: historical.thread_id,
        reply_to: historical.id,
      });
      const newReply = await f.send(muse.token.token, name + ' current reply.', {
        thread_id: historical.thread_id,
        reply_to: historical.id,
      });
      for (const [message, date] of [
        [historical, dates.old],
        [recent, dates.today],
        [oldReply, dates.old],
        [newReply, dates.today],
      ]) {
        app.database
          .prepare('UPDATE messages SET created_at=? WHERE id=?')
          .run(date.iso, message.id);
      }
      conversations.push({ name, historical, recent, oldReply, newReply });
    }
    await f.start();
    for (const { name, historical, recent, oldReply, newReply } of conversations) {
      await page.evaluate((id) => {
        location.hash = 'thread=' + id;
      }, historical.thread_id);
      await page.waitForFunction(
        (name) => document.querySelector('#thread-title').textContent === name,
        name,
      );
      await assertTime(page, '#messages', historical, dates.old);
      await assertTime(page, '#messages', recent, dates.today);
      const dividers = await page.locator('#messages .message-day-divider').allTextContents();
      assert.ok(
        dividers.some((label) => /September 12, 2025/.test(label)),
        'historical messages retain their date divider',
      );
      assert.ok(dividers.includes('Today'));
      if (name === 'Muse') {
        await assertTime(page, '#messages', oldReply, dates.old);
        await assertTime(page, '#messages', newReply, dates.today);
        assert.equal(await page.locator('#topic-panel').isHidden(), true);
        continue;
      }
      await page.locator(`[data-action="open-topic"][data-id="${historical.id}"]`).click();
      await assertTime(page, '#topic-root', historical, dates.old);
      await assertTime(page, '#topic-messages', oldReply, dates.old);
      await assertTime(page, '#topic-messages', newReply, dates.today);
      assert.deepEqual(
        await page.locator('#topic-root .message-day-divider').allTextContents(),
        ['September 12, 2025'],
        'the original message has its own visible date',
      );
      assert.deepEqual(
        await page.locator('#topic-messages .message-day-divider').allTextContents(),
        ['Today'],
        'replies show day changes without repeating the original date',
      );
      assert.equal(
        await page
          .locator('#topic-messages .message-day-divider')
          .evaluate((element) => element.nextElementSibling.dataset.message),
        newReply.id,
        'the new date appears directly before its first reply',
      );
      if (name === 'Team') {
        const proof = proofDirectory('chat-typography');
        await mkdir(proof, { recursive: true });
        await page.screenshot({ path: join(proof, 'history.png') });
      }
      await page.locator('#close-topic').click();
    }
  },
);

async function assertInter(page, selector) {
  await page.locator(selector).first().waitFor();
  assert.equal(
    await page
      .locator('link[rel="preload"][as="font"][href="/InterVariable.woff2"][crossorigin]')
      .count(),
    1,
  );
  await page.evaluate(() => document.fonts.ready);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('DOM.enable');
  await cdp.send('CSS.enable');
  const { root } = await cdp.send('DOM.getDocument');
  const { nodeId } = await cdp.send('DOM.querySelector', {
    nodeId: root.nodeId,
    selector,
  });
  const { fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId });
  assert.ok(
    fonts.some(
      (font) => /Inter/i.test(font.familyName) && font.isCustomFont && font.glyphCount > 0,
    ),
    JSON.stringify(fonts),
  );
  await cdp.detach();
}

test('sign-in, app connections, Help and Settings render the same bundled type as chat', async (t) => {
  const { page, base, start } = await fixture(t);
  await page.setViewportSize({ width: 320, height: 640 });
  for (const [path, selector] of [
    ['/manage.html', '#auth-submit'],
    ['/mcp-connect.html', '#page-title'],
    ['/guide.html', '.help-content h1'],
    ['/agents.html', '.agent-info strong'],
    ['/agents.html#connect-agent', '#connect-title'],
    ['/agents.html#instructions', '.instruction-preview p'],
    ['/agents.html#access', '#account-name'],
  ]) {
    if (path === '/agents.html') await start();
    await page.goto(base + path);
    await assertInter(page, selector);
    if (path.endsWith('#connect-agent')) {
      await page.click('[data-host="codex"]');
      await assertInter(page, '#create-agent');
      await assertInter(page, '#new-agent-form label');
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), path);
  }
});

test(
  'the self-hosted Inter font is served as WOFF2 and actually renders message glyphs',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page, muse } = f;
    await f.send(muse.token.token, 'Reliable context, thoughtfully shared.', {
      thread_id: 'thr_team',
    });
    const downloaded = page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/InterVariable.woff2',
    );
    await f.start();
    const font = await downloaded;
    assert.equal(font.status(), 200);
    assert.match(font.headers()['content-type'], /font\/woff2/);
    const bytes = await font.body();
    assert.equal(bytes.subarray(0, 4).toString('ascii'), 'wOF2');
    assert.ok(bytes.length > 10000);
    await assertInter(page, '#messages .message-text');
    const license = await page.request.get(f.base + '/Inter-LICENSE.txt');
    assert.equal(license.status(), 200);
    assert.match(license.headers()['content-type'], /^text\/plain/);
    assert.match(await license.text(), /SIL OPEN FONT LICENSE/i);
  },
);

async function composerBounds(page, prefix) {
  return page.evaluate((prefix) => {
    const input = document.querySelector('#' + prefix + '-message');
    const composer = document.querySelector('#' + prefix + '-composer');
    const send = document.querySelector('#' + prefix + '-send');
    const scroll = document.querySelector(prefix === 'main' ? '#message-scroll' : '#topic-scroll');
    return {
      input: input.getBoundingClientRect().toJSON(),
      composer: composer.getBoundingClientRect().toJSON(),
      send: send.getBoundingClientRect().toJSON(),
      scroll: scroll.getBoundingClientRect().toJSON(),
      scrollHeight: input.scrollHeight,
      clientHeight: input.clientHeight,
      viewport: { width: innerWidth, height: innerHeight },
      documentWidth: document.documentElement.scrollWidth,
      documentHeight: document.documentElement.scrollHeight,
    };
  }, prefix);
}

test(
  'mobile channel and thread composers start compact, grow for multiline drafts and stay inside the viewport',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page, muse } = f;
    const root = await f.send(muse.token.token, 'A little room to talk.', {
      thread_id: 'thr_team',
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await f.start();
    for (const viewport of [
      { width: 390, height: 844 },
      { width: 320, height: 560 },
    ]) {
      await page.setViewportSize(viewport);
      for (const prefix of ['main', 'topic']) {
        if (prefix === 'topic') {
          // On a phone, a tap on the message shows its Reply.
          await page.locator(`#messages .message[data-message="${root.id}"] .message-text`).click();
          await page.locator(`[data-action="open-topic"][data-id="${root.id}"]`).click();
          await page.locator('#topic-root .message').waitFor();
        }
        const input = page.locator('#' + prefix + '-message');
        await input.fill('');
        const empty = await composerBounds(page, prefix);
        assert.ok(empty.input.height >= 40 && empty.input.height <= 60, JSON.stringify(empty));
        assert.ok(empty.composer.height <= 185, 'an empty mobile composer stays compact');
        await input.fill('First line\nSecond line\nThird line');
        const multiline = await composerBounds(page, prefix);
        assert.ok(
          multiline.input.height > empty.input.height + 20,
          'multiline drafts expand without manual resizing',
        );
        await input.fill(Array.from({ length: 30 }, (_, i) => `Line ${i + 1}`).join('\n'));
        const long = await composerBounds(page, prefix);
        // The input grows to about 40% of a tall window, and stays small on a short one.
        assert.ok(long.input.height <= (viewport.height <= 560 ? 110 : viewport.height * 0.4 + 1));
        assert.ok(long.scrollHeight > long.clientHeight, 'long drafts scroll within the textarea');
        assert.ok(
          long.composer.top > 0 && long.composer.bottom <= viewport.height + 1,
          JSON.stringify(long),
        );
        assert.ok(
          long.send.left >= 0 &&
            long.send.right <= viewport.width &&
            long.send.bottom <= viewport.height + 1,
        );
        assert.ok(long.scroll.height >= 80, 'the conversation retains useful visible space');
        assert.ok(
          long.documentWidth <= viewport.width && long.documentHeight <= viewport.height + 1,
        );
        await input.fill('');
        assert.equal(
          (await composerBounds(page, prefix)).input.height,
          empty.input.height,
          'clearing a draft restores the compact composer',
        );
        if (prefix === 'topic') await page.locator('#close-topic').click();
      }
    }
  },
);
