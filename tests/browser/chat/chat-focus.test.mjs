import { seedProjectChannel } from '../../helpers/project-channel.mjs';
import assert from 'node:assert/strict';
import { messagePosted } from '../../helpers/chat-browser.mjs';
import { captureProof, assertNoHorizontalOverflow } from '../../helpers/browser.mjs';
import {
  browserTest,
  holdRequest,
  routeOnce,
  waitForAppIdle,
  topicButton,
} from '../../helpers/native-browser.mjs';

async function sent(page, prefix) {
  await page.waitForFunction(
    (prefix) => document.querySelector(`#${prefix}-send-result`).textContent === 'Message sent.',
    prefix,
  );
}

browserTest(
  'a phone jump focuses the message without lifting its action bar over the preceding text',
  async ({ page, send, owner, muse, start }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const message = await send(muse, 'Ready for review', { to: [owner.principal.id] });
    await start('thread=' + message.thread_id + '&message=' + message.id);
    const target = page.locator(`#messages .message[data-message="${message.id}"]`);
    await target.and(page.locator(':focus')).waitFor();
    const action = target.locator('.reaction-add-inline');
    const active = () => action.evaluate((el) => getComputedStyle(el).pointerEvents);
    assert.equal(await active(), 'none');
    await action.focus();
    assert.equal(await active(), 'auto');
    await assertNoHorizontalOverflow(page);
  },
);

browserTest(
  'switching conversations shows the right heading and cached transcript while fresh history loads',
  { timeout: 30000 },
  async ({ page, send, muse, owner, start }) => {
    const team = await send(muse, 'Team context');
    const direct = await send(muse, 'A private conversation', {
      to: [owner.principal.id],
    });
    await start();
    const directRow = page.locator(`[data-action="thread"][data-id="${direct.thread_id}"]`);
    const teamRow = page.locator(`#messages .message[data-message="${team.id}"]`);
    const dot = () =>
      teamRow
        .locator('.message-meta > strong')
        .evaluate((sender) => getComputedStyle(sender, '::after').content);
    await teamRow.locator('.new-message-label').waitFor({ state: 'attached' });
    assert.notEqual(await dot(), 'none');
    await page.waitForFunction(() => document.title === '(1) Team · Relay');
    // A known DM's first page carries its metadata, so it asks for none separately.
    const metadataReads = [];
    page.on('request', (sent) => {
      const url = new URL(sent.url());
      if (url.pathname.endsWith(direct.thread_id) && url.searchParams.has('metadata_only'))
        metadataReads.push(url.href);
    });
    const request = await holdRequest(
      page,
      (url) => url.pathname === `/api/v1/threads/${direct.thread_id}`,
    );
    await directRow.click();
    await request.requested;
    try {
      assert.equal(await page.locator('#thread-title').innerText(), 'Muse');
      assert.equal(await page.title(), '(1) Muse · Relay');
      assert.equal(
        await page.locator('#main-composer').isVisible(),
        true,
        'loading keeps the composer in its place, so nothing jumps when messages arrive',
      );
      assert.equal(await page.locator('#history-status').innerText(), 'Loading messages…');
    } finally {
      request.release();
    }
    await page.locator(`#messages .message[data-message="${direct.id}"]`).waitFor();
    await page.waitForFunction(() => document.title === 'Muse · Relay');
    assert.deepEqual(metadataReads, []);

    await waitForAppIdle(page);
    const loading = await holdRequest(page, (url) => url.pathname === '/api/v1/team');
    await page.locator('#team-link').click();
    await loading.requested;
    try {
      assert.ok(await teamRow.isVisible());
      assert.equal(await dot(), 'none', 'the preview dropped the old unread dot');
      assert.ok(await page.locator('#messages').evaluate((element) => element.inert));
      assert.ok(await page.locator('.history-skeleton').isHidden());
      assert.equal(await page.locator('#history-status').innerText(), 'Loading messages…');
      assert.equal(await page.locator(`#messages [data-message="${direct.id}"]`).count(), 0);
    } finally {
      loading.release();
    }
    await page.waitForFunction(() => !document.querySelector('#messages').inert);
    assert.equal(await page.locator('#history-status').innerText(), '');
    assert.equal(await teamRow.count(), 1);
  },
);

browserTest(
  'confirmed click-send returns focus to the matching channel or thread composer',
  { timeout: 30000 },
  async ({ page, send, muse, start }) => {
    const root = await send(muse, 'Discuss this here');
    await start();
    for (const prefix of ['main', 'topic']) {
      if (prefix === 'topic') {
        await topicButton(page, root).click();
        await page.locator('#topic-root .message').waitFor();
      }
      const composer = page.locator(`#${prefix}-composer`);
      const input = page.locator(`#${prefix}-message`);
      const submit = composer.getByRole('button', {
        name: prefix === 'main' ? 'Send' : 'Reply',
        exact: true,
      });
      assert.ok(await submit.isDisabled());
      if (prefix === 'main') {
        const single = (await input.boundingBox()).height;
        await input.fill('Line\n'.repeat(40));
        const tall = (await input.boundingBox()).height;
        assert.ok(tall > single * 3 && tall <= page.viewportSize().height * 0.4 + 1);
        await input.fill('');
        assert.ok(Math.abs((await input.boundingBox()).height - single) < 1, 'shrinks back');
      }
      await input.fill('A short reply');
      assert.ok(await submit.isEnabled());
      const before = await composer.boundingBox();
      await submit.click();
      await sent(page, prefix);
      assert.equal(await page.evaluate(() => document.activeElement.id), `${prefix}-message`);
      assert.equal(await input.inputValue(), '');
      assert.ok(await input.isEditable());
      const after = await composer.boundingBox();
      assert.ok(
        Math.abs(before.height - after.height) < 1 && Math.abs(before.y - after.y) < 1,
        'successful send feedback does not shift the composer',
      );
    }
  },
);

browserTest(
  'a slow send does not steal focus from another control or a conversation visited afterward',
  async ({ app, page, start }) => {
    seedProjectChannel(app.database);
    await start();
    let request = await holdRequest(page, '**/api/v1/messages');
    await page.locator('#main-message').fill('Send while I use another control');
    await page.locator('#main-send').click();
    await request.requested;
    await page.locator('#main-attention-label').focus();
    request.release();
    await sent(page, 'main');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'main-attention-label');

    request = await holdRequest(page, '**/api/v1/messages');
    await page.locator('#main-message').fill('Send while I change channels');
    await page.locator('#main-send').click();
    await request.requested;
    await page.locator('#custom-channels [data-id="thr_channel_projects"]').click();
    await page.locator('#main-composer').waitFor({ state: 'visible' });
    await page.locator('#main-message').fill('Keep the Projects draft');
    const response = page.waitForResponse(messagePosted);
    request.release();
    await response;
    await page.waitForFunction(
      () => document.querySelector('#main-message').value === 'Keep the Projects draft',
    );
    assert.equal(await page.locator('#thread-title').innerText(), 'Projects');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'main-message');

    await page.locator('#team-link').click();
    await page.locator('#main-composer').waitFor({ state: 'visible' });
    request = await holdRequest(page, '**/api/v1/messages');
    await page.locator('#main-message').fill('Send while I leave and return');
    await page.locator('#main-send').click();
    await request.requested;
    await page.locator('#custom-channels [data-id="thr_channel_projects"]').click();
    await page.locator('#main-composer').waitFor({ state: 'visible' });
    await page.locator('#team-link').click();
    await page.locator('#main-composer').waitFor({ state: 'visible' });
    await page.evaluate(() => document.activeElement.blur());
    request.release();
    await sent(page, 'main');
    assert.equal(
      await page.evaluate(() => document.activeElement.tagName),
      'BODY',
      'returning to the same channel does not restore an old focus request',
    );
  },
);

browserTest(
  'keyboard opening a mobile thread moves focus into it; pointer, hash and live updates do not autofocus',
  async ({ page, send, muse, start, grok }) => {
    const root = await send(muse, 'A focused discussion');
    await page.setViewportSize({ width: 390, height: 844 });
    await start();
    await page.locator('#main-message').fill('Preserve the channel draft');
    const trigger = topicButton(page, root);
    await trigger.focus();
    await trigger.press('Enter');
    await page.locator('#topic-root .message').waitFor();
    assert.equal(await page.locator('#conversation').isHidden(), true);
    assert.equal(
      await page.evaluate(
        () => document.activeElement === document.querySelector('#topic-panel h2'),
      ),
      true,
    );
    await page.locator('#close-topic').click();
    assert.equal(await trigger.evaluate((element) => element === document.activeElement), true);
    assert.equal(await page.locator('#main-message').inputValue(), 'Preserve the channel draft');

    await trigger.click();
    await page.locator('#topic-root .message').waitFor();
    assert.equal(
      await page.evaluate(
        () => document.activeElement === document.querySelector('#topic-panel h2'),
      ),
      false,
    );
    await page.locator('#close-topic').click();
    await page.evaluate((id) => {
      location.hash = `topic=${id}`;
    }, root.id);
    await page.locator('#topic-root .message').waitFor();
    assert.equal(
      await page.evaluate(
        () => document.activeElement === document.querySelector('#topic-panel h2'),
      ),
      false,
    );

    await page.locator('#topic-message').fill('Keep typing while the conversation updates');
    const reply = await send(grok, 'A new reply arrived', {
      reply_to: root.id,
    });
    await page.locator(`#topic-messages .message[data-message="${reply.id}"]`).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'topic-message');
    assert.equal(
      await page.locator('#topic-message').inputValue(),
      'Keep typing while the conversation updates',
    );
  },
);

browserTest(
  'mobile navigation keeps Settings and Help accessible without the desktop header',
  async ({ page, api, owner, send, start }) => {
    for (let index = 0; index < 10; index++) {
      const agent = await api('/agents', owner.access_key, {
        name: `Fixture teammate ${index + 1}`,
      });
      await send(agent, 'A short conversation preview', {
        to: [owner.principal.id],
      });
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await start();
    assert.equal(await page.locator('.topbar').isHidden(), true);
    await page.locator('#open-nav').click();
    const footer = page.locator('.sidebar-footer');
    const box = await footer.boundingBox();
    assert.ok(
      box.y >= 0 && box.y + box.height <= 844,
      'account and navigation footer stays in the visible viewport with a long conversation list',
    );
    const scroll = await page
      .locator('.sidebar-lists')
      .evaluate((element) => ({ total: element.scrollHeight, visible: element.clientHeight }));
    assert.ok(scroll.total > scroll.visible, 'the long conversation list scrolls independently');
    for (const [label, destination] of [
      ['Settings', '/agents.html'],
      ['Help', '/guide.html'],
    ]) {
      const link = page.locator('.mobile-workspace-links').getByRole('link', { name: label });
      assert.equal(await link.isVisible(), true);
      assert.equal(await link.getAttribute('href'), destination);
      assert.ok(
        (await link.boundingBox()).height >= 44,
        'mobile navigation retains a full touch target',
      );
      await link.click();
      await page.waitForURL('**' + destination);
      await page.goBack();
      await page.locator('#workspace').waitFor({ state: 'visible' });
      await page.locator('#open-nav').click();
    }
    await page.locator('#close-nav').click();
    await page.setViewportSize({ width: 1440, height: 900 });
    assert.equal(await page.locator('.topbar').isHidden(), true);
    assert.equal(await page.locator('.workspace-links').isVisible(), true);
    assert.equal(
      await page.locator('.workspace-links').getByRole('link', { name: 'Settings' }).isVisible(),
      true,
    );
  },
);

const workspaceEntryPoints = [
  {
    path: '/',
    name: 'workspace',
    loader: '#boot',
    content: '#workspace',
    auth: '#boot-error',
    status: 'Opening your workspace…',
    topbar: false,
  },
  {
    path: '/agents.html',
    name: 'agents',
    loader: '#loading',
    content: '#workspace',
    auth: '#load-error',
    status: 'Opening agent settings…',
    topbar: true,
  },
  // Signed in, the sign-in page continues to Settings → Access.
  {
    path: '/manage.html',
    name: 'access',
    loader: '#boot-state',
    content: '#access',
    auth: '#onboarding',
    status: 'Opening your workspace…',
    topbar: true,
  },
];

for (const reducedMotion of ['no-preference', 'reduce'])
  browserTest(
    `workspace opening stays calm and hides incomplete content (${reducedMotion})`,
    async ({ page, base, signIn }, t) => {
      const compact = reducedMotion === 'reduce';
      const viewport = compact ? { width: 320, height: 640 } : { width: 1280, height: 900 };
      await page.setViewportSize(viewport);
      await page.emulateMedia({ reducedMotion });
      await signIn();
      for (const entry of workspaceEntryPoints) {
        const request = await holdRequest(page, '**/api/v1/me');
        t.after(request.release);
        await page.goto(base + entry.path, { waitUntil: 'domcontentloaded' });
        await request.requested;
        const loader = page.locator(entry.loader);
        assert.equal(await loader.isVisible(), true, entry.name);
        assert.equal(await loader.getAttribute('role'), 'status');
        assert.equal(await loader.getAttribute('aria-atomic'), 'true');
        assert.equal(await loader.locator('.workspace-loader-brand').innerText(), 'Relay');
        assert.equal(await loader.locator('p').innerText(), entry.status);
        assert.equal(
          await page.locator('.topbar').isHidden(),
          true,
          'old top navigation stays hidden during opening',
        );
        assert.equal(await page.locator(entry.auth).isHidden(), true);
        assert.equal(await page.locator(entry.content).isHidden(), true);
        assert.equal(
          await loader.locator('.workspace-loader-mark .openrelay-logo > span').count(),
          9,
        );
        await page.evaluate(() => document.fonts.ready);
        const { x, y, width, height } = await loader.boundingBox();
        assert.deepEqual(
          { x, y, width, height },
          { x: 0, y: 0, ...viewport },
          entry.name + ' loader fills the viewport',
        );
        const moving = await loader.evaluate(
          (el) => el.getAnimations({ subtree: true }).length > 0,
        );
        assert.equal(moving, !compact, 'loader respects reduced motion');
        await assertNoHorizontalOverflow(page);
        await captureProof(
          page,
          `${entry.name}-loader-${compact ? 'mobile-reduced-motion' : 'desktop'}.png`,
        );
        request.release();
        await loader.waitFor({ state: 'hidden' });
        await page.locator(entry.content).waitFor({ state: 'visible' });
        assert.equal(await page.locator(entry.auth).isHidden(), true);
        assert.equal(
          await page.locator('.topbar').isVisible(),
          entry.topbar,
          entry.name + ' keeps its appropriate navigation',
        );
        if (entry.path === '/') await page.locator('#main-composer').waitFor({ state: 'visible' });
        await waitForAppIdle(page);
      }
    },
  );

for (const entry of workspaceEntryPoints) {
  browserTest(
    `opening ${entry.name} distinguishes a signed-out session from a temporary outage`,
    async ({ page, base, signIn }) => {
      // Use the server's real 401. Interception must not change during the sign-in redirect.
      await page.goto(base + entry.path, { waitUntil: 'domcontentloaded' });
      await page.locator('#onboarding[data-mode="login"] #auth-form').waitFor();
      assert.equal(new URL(page.url()).pathname, '/manage.html');
      assert.ok(await page.locator('#boot-state').isHidden());
      assert.ok(await page.locator('.topbar').isVisible());

      await signIn();
      await routeOnce(page, '**/api/v1/me', (route) =>
        route.fulfill({ status: 503, json: { error: { message: 'Temporarily unavailable' } } }),
      );
      await page.goto(base + entry.path, { waitUntil: 'domcontentloaded' });
      const retry = page.locator(entry.auth).getByRole('button', { name: 'Try again' });
      await retry.waitFor();
      assert.equal(new URL(page.url()).pathname, entry.path);
      assert.ok(await page.locator(entry.loader).isHidden());
      assert.ok(await page.locator(entry.content).isHidden());
      assert.ok(await page.locator('.topbar').isVisible());

      await retry.click();
      await page.locator(entry.content).waitFor();
      assert.ok(await retry.isHidden());
    },
  );
}
