import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { sendWithEnter, wakeRecipients } from '../helpers/chat-browser.mjs';
import { nativeBrowserFixture as fixture } from '../helpers/native-browser.mjs';
import { proofDirectory } from '../helpers/browser.mjs';

test(
  'Enter sends Team messages and replies to everyone; Shift+Enter inserts a newline and selected recipients narrow delivery',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, muse, grok, codex, owner } = f;
    await f.start();
    const all = [muse.principal.id, grok.principal.id, codex.principal.id].sort();
    await page.locator('#main-message').fill('First line');
    await page.locator('#main-message').press('Shift+Enter');
    await page.locator('#main-message').pressSequentially('Second line');
    assert.equal(await page.locator('#main-message').inputValue(), 'First line\nSecond line');
    const root = await sendWithEnter(page, '#main-message');
    assert.equal(root.content, 'First line\nSecond line');
    assert.deepEqual(wakeRecipients(f, root), all);
    await page.locator(`[data-action="open-topic"][data-id="${root.id}"]`).click();
    await page.waitForFunction(
      () =>
        !document.querySelector('#topic-message').readOnly &&
        document.querySelector('#topic-root .message'),
    );
    assert.equal(await page.locator('#topic-attention-label').innerText(), 'Notify: Everyone');
    await page.locator('#topic-message').fill('Everyone can follow this thread');
    const reply = await sendWithEnter(page, '#topic-message');
    assert.equal(reply.reply_to, root.id);
    assert.deepEqual(wakeRecipients(f, reply), all);
    await page.locator('#topic-attention-label').click();
    await page.locator(`#topic-targets input[value="${muse.principal.id}"]`).check();
    await page.locator('#topic-attention-label').click();
    await page.locator('#topic-message').fill('A question for Muse');
    const targeted = await sendWithEnter(page, '#topic-message');
    assert.deepEqual(wakeRecipients(f, targeted), [muse.principal.id]);
    assert.equal(await page.locator('#topic-attention-label').innerText(), 'Notify: Everyone');
    await page.locator('#close-topic').click();
    const direct = await f.send(muse.token.token, 'Direct conversation', {
      to: [owner.principal.id],
    });
    await page.evaluate((id) => {
      location.hash = 'thread=' + id;
    }, direct.thread_id);
    await page.waitForFunction(
      () => document.querySelector('#thread-title').textContent === 'Muse',
    );
    await page.locator('#main-message').fill('Direct answer');
    const dm = await sendWithEnter(page, '#main-message');
    assert.deepEqual(wakeRecipients(f, dm), [muse.principal.id]);
  },
);

test(
  'composition, held Enter, and a second Enter while sending do not create accidental messages',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await f.start();
    let requests = 0;
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/v1/messages')
        requests++;
    });
    await page.locator('#main-message').fill('A composed message');
    await page
      .locator('#main-message')
      .dispatchEvent('keydown', { key: 'Enter', isComposing: true });
    await page.locator('#main-message').dispatchEvent('keydown', { key: 'Enter', keyCode: 229 });
    await page.locator('#main-message').dispatchEvent('keydown', { key: 'Enter', repeat: true });
    assert.equal(requests, 0);
    let release, arrived;
    const held = new Promise((done) => {
        release = done;
      }),
      requested = new Promise((done) => {
        arrived = done;
      });
    await page.route('**/api/v1/messages', async (route) => {
      arrived();
      await held;
      await route.continue();
    });
    const response = page.waitForResponse(
      (r) => new URL(r.url()).pathname === '/api/v1/messages' && r.request().method() === 'POST',
    );
    await page.locator('#main-message').press('Enter');
    await requested;
    await page.locator('#main-message').press('Enter');
    assert.equal(requests, 1);
    release();
    assert.equal((await response).status(), 201);
    await page.waitForFunction(() => document.querySelector('#main-message').value === '');
    assert.equal(requests, 1);
  },
);

test(
  'narrow desktop thread composers keep delivery, visibility and send actions readable',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page, owner, muse, grok, team } = f;
    f.app.database
      .prepare('UPDATE principals SET name=? WHERE id=?')
      .run('Alexandra Example', owner.principal.id);
    const root = await f.send(owner.access_key, 'What should we focus on this week?', {
      thread_id: team.id,
    });
    await f.send(muse.token.token, 'I can explore a few options and share the tradeoffs.', {
      thread_id: team.id,
      reply_to: root.id,
    });
    await f.send(grok.token.token, 'Let’s start with the smallest useful improvement.', {
      thread_id: team.id,
      reply_to: root.id,
    });
    await f.start();
    await page.locator(`[data-action="open-topic"][data-id="${root.id}"]`).click();
    await page.locator('#topic-messages .message').last().waitFor();
    await page.evaluate(() => document.fonts.ready);
    const proof = proofDirectory('composer-polish');
    await mkdir(proof, { recursive: true });
    for (const width of [1440, 1163, 1024, 800, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      const prefixes = width >= 800 ? ['main', 'topic'] : ['topic'];
      for (const prefix of prefixes) {
        const bounds = await page.locator(`#${prefix}-composer`).evaluate((composer) => {
          const label = composer.querySelector('.attention-label-text');
          const note = composer.querySelector('.composer-note');
          const actions = composer.querySelector('.send-button');
          return {
            label: label.getBoundingClientRect().toJSON(),
            text: label.textContent,
            labelWidth: label.clientWidth,
            textWidth: label.scrollWidth,
            note: note.getBoundingClientRect().toJSON(),
            noteText: note.textContent,
            actions: actions.getBoundingClientRect().toJSON(),
            composer: composer.getBoundingClientRect().toJSON(),
          };
        });
        assert.equal(bounds.text, 'Notify: Everyone');
        assert.ok(
          bounds.textWidth <= bounds.labelWidth + 1,
          `${prefix} delivery label is not ellipsized at ${width}px: ${JSON.stringify(bounds)}`,
        );
        assert.match(bounds.noteText, /Visible to Team/);
        assert.ok(
          bounds.note.width > 0 && bounds.note.height > 0,
          'visibility disclosure remains rendered',
        );
        assert.ok(
          bounds.label.right <= bounds.actions.left + 1 ||
            bounds.label.bottom <= bounds.actions.top + 1,
          'delivery selection stays beside or above actions without overlap',
        );
        // Keep the audience visible beside Send on phones too.
        assert.ok(
          bounds.note.right <= bounds.actions.left + 1 ||
            bounds.note.bottom <= bounds.actions.top + 1 ||
            bounds.note.top >= bounds.actions.bottom - 1,
          'visibility disclosure stays beside, above or below actions without overlap',
        );
        assert.ok(
          bounds.actions.right <= bounds.composer.right &&
            bounds.actions.bottom <= bounds.composer.bottom,
        );
      }
      if (width > 960) {
        assert.equal(await page.locator('.account-copy strong').innerText(), 'Alexandra Example');
        assert.ok(
          await page
            .locator('.account-copy strong')
            .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
          'account name fits instead of clipping',
        );
      }
      await page.screenshot({ path: join(proof, `${width}.png`) });
    }
  },
);

test(
  'notification menus keep every recipient reachable in both composers on narrow and short screens',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t),
      { page, owner, muse, team } = f;
    for (let i = 0; i < 12; i++)
      await f.api('/agents', owner.access_key, {
        name: 'Teammate ' + String(i + 1).padStart(2, '0'),
      });
    await f.api('/team', owner.access_key);
    const root = await f.send(muse.token.token, 'A discussion for the whole team.', {
      thread_id: team.id,
    });
    await f.start();
    for (const viewport of [
      { width: 320, height: 480 },
      { width: 844, height: 390 },
      { width: 1280, height: 400 },
    ]) {
      await page.setViewportSize(viewport);
      for (const prefix of ['main', 'topic']) {
        if (prefix === 'topic') {
          // On a phone, a tap on the message shows its Reply.
          await page.locator(`#messages .message[data-message="${root.id}"] .message-text`).click();
          await page.locator(`[data-action="open-topic"][data-id="${root.id}"]`).click();
          await page.locator(`#topic-root .message[data-message="${root.id}"]`).waitFor();
        }
        await page.locator(`#${prefix}-message`).fill('A longer draft.\n'.repeat(8));
        await page.locator(`#${prefix}-attention-label`).click();
        const menu = page.locator(`#${prefix}-targets`),
          choices = menu.locator('input[type="checkbox"]');
        assert.equal(await choices.count(), 16, 'Everyone and all 15 agents remain available');
        const bounds = await menu.evaluate((element) => {
          const rect = element.getBoundingClientRect();
          return {
            top: rect.top,
            bottom: rect.bottom,
            left: rect.left,
            right: rect.right,
            height: element.clientHeight,
            total: element.scrollHeight,
            header: document.querySelector('.topbar').getBoundingClientRect().bottom,
            viewportWidth: innerWidth,
            viewportHeight: innerHeight,
          };
        });
        assert.ok(
          bounds.top >= bounds.header && bounds.bottom <= bounds.viewportHeight,
          `${prefix} menu fits vertically at ${viewport.width}x${viewport.height}: ${JSON.stringify(bounds)}`,
        );
        assert.ok(
          bounds.left >= 0 && bounds.right <= bounds.viewportWidth,
          'recipient menu fits horizontally',
        );
        assert.ok(bounds.total > bounds.height, 'long recipient menu scrolls internally');
        await choices.last().check();
        assert.equal(await choices.last().isChecked(), true);
        assert.ok(
          await menu.evaluate((element) => element.scrollTop > 0),
          'last recipient is reachable by scrolling the menu',
        );
        await menu.locator('input[value="all"]').check();
        assert.equal(
          await page.locator(`#${prefix}-attention-label`).innerText(),
          'Notify: Everyone',
        );
        assert.equal(
          await menu.locator('input[value="all"]').isChecked(),
          true,
          'Everyone remains reachable after scrolling down',
        );
        assert.ok(
          await page.evaluate(
            () => scrollY === 0 && document.documentElement.scrollWidth <= innerWidth,
          ),
        );
        await page.locator(`#${prefix}-attention-label`).click();
        if (prefix === 'topic') await page.locator('#close-topic').click();
      }
    }
  },
);

test('named replies, separate side drafts and clearing the last person survive a reload', async (t) => {
  const f = await fixture(t),
    { page, muse, grok, owner } = f;
  const root = await f.send(owner.access_key, 'Compare these', {
    thread_id: 'thr_team',
    mentions: [muse.principal.id, grok.principal.id],
  });
  const aside = await f.send(muse.token.token, 'One detail?', {
    thread_id: 'thr_team',
    reply_to: root.id,
    mentions: [owner.principal.id],
  });
  await f.start('thread=thr_team&topic=' + root.id);
  const input = page.locator('#topic-message'),
    label = page.locator('#topic-attention-label');
  const row = page.locator('#topic-messages [data-message="' + aside.id + '"]');
  await row.waitFor();
  assert.match(await label.innerText(), /\+1/);
  await input.fill('Group draft');
  await row.hover();
  await row.locator('.message-reply-desktop').click();
  assert.equal(await input.inputValue(), '');
  assert.equal(await label.innerText(), 'Notify: Muse');
  await input.fill('Specific answer');
  await page.reload();
  await page.locator('#return-to-thread').click();
  assert.equal(await input.inputValue(), 'Group draft');
  await page.setViewportSize({ width: 390, height: 844 });
  await row.locator('.message-text').click();
  await row.locator('.message-reply-touch').click({ timeout: 3500 });
  assert.equal(await input.inputValue(), 'Specific answer');
  await label.click();
  await page.locator('#topic-targets input[value="' + muse.principal.id + '"]').uncheck();
  assert.equal(await page.locator('#topic-send').isDisabled(), true);
  await page.locator('#topic-targets [data-action="clear-targets"]').click();
  await label.click();
  const response = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/messages') && r.request().method() === 'POST',
  );
  await input.press('Enter');
  const message = (await (await response).json()).message;
  assert.equal(message.reply_to, aside.id);
  assert.deepEqual(wakeRecipients(f, message), [muse.principal.id]);
  await page.waitForFunction(
    () => document.querySelector('#topic-message').value === 'Group draft',
  );
  const summary = await sendWithEnter(page, '#topic-message');
  assert.equal(summary.reply_to, root.id);
  assert.deepEqual(wakeRecipients(f, summary), [muse.principal.id, grok.principal.id].sort());
});
