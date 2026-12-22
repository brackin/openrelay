import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { nativeBrowserFixture as fixture, waitForAppIdle } from '../helpers/native-browser.mjs';

async function holdRequest(page, matcher) {
  let release, arrived;
  const held = new Promise((done) => {
    release = done;
  });
  const requested = new Promise((done) => {
    arrived = done;
  });
  await page.route(
    matcher,
    async (route) => {
      arrived();
      await held;
      await route.continue();
    },
    { times: 1 },
  );
  return { release, requested };
}

async function sent(page, prefix) {
  await page.waitForFunction(
    (prefix) => document.querySelector(`#${prefix}-send-result`).textContent === 'Message sent.',
    prefix,
  );
}

test(
  'cached conversation headings match the selected conversation while fresh metadata is loading',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const direct = await f.send(f.muse.token.token, 'A private conversation', {
      to: [f.owner.principal.id],
    });
    await f.start();
    const directRow = page.locator(`[data-action="thread"][data-id="${direct.thread_id}"]`);
    assert.equal(
      await directRow.getAttribute('title'),
      'A private conversation',
      'the latest message remains discoverable without a third sidebar line',
    );
    assert.equal(
      await directRow.locator('.thread-copy > .thread-activity').innerText(),
      'Active now',
    );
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
    await page.locator(`[data-action="thread"][data-id="${direct.thread_id}"]`).click();
    await request.requested;
    try {
      assert.equal(await page.locator('#thread-title').innerText(), 'Muse');
      assert.equal(await page.title(), 'Muse · Relay');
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
    assert.deepEqual(metadataReads, []);
  },
);

test(
  'confirmed click-send returns focus to the matching channel or thread composer',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const root = await f.send(f.muse.token.token, 'Discuss this here', { thread_id: f.team.id });
    await f.start();
    for (const prefix of ['main', 'topic']) {
      if (prefix === 'topic') {
        await page.locator(`[data-action="open-topic"][data-id="${root.id}"]`).click();
        await page.locator('#topic-root .message').waitFor();
      }
      await page.locator(`#${prefix}-message`).fill('A short reply');
      const before = await page.locator(`#${prefix}-composer`).boundingBox();
      await page.locator(`#${prefix}-send`).click();
      await sent(page, prefix);
      assert.equal(await page.evaluate(() => document.activeElement.id), `${prefix}-message`);
      assert.equal(await page.locator(`#${prefix}-message`).inputValue(), '');
      assert.equal(
        await page.locator(`#${prefix}-message`).evaluate((element) => element.readOnly),
        false,
      );
      const after = await page.locator(`#${prefix}-composer`).boundingBox();
      assert.ok(
        Math.abs(before.height - after.height) < 1 && Math.abs(before.y - after.y) < 1,
        'successful send feedback does not shift the composer',
      );
    }
  },
);

test(
  'a slow send does not steal focus from another control or a conversation visited afterward',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await f.start();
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
    await page.locator('#random-link').click();
    await page.locator('#main-composer').waitFor({ state: 'visible' });
    await page.locator('#main-message').fill('Keep the Random draft');
    const response = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/v1/messages',
    );
    request.release();
    await response;
    await page.waitForFunction(
      () => document.querySelector('#main-message').value === 'Keep the Random draft',
    );
    assert.equal(await page.locator('#thread-title').innerText(), 'Random');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'main-message');

    await page.locator('#team-link').click();
    await page.locator('#main-composer').waitFor({ state: 'visible' });
    request = await holdRequest(page, '**/api/v1/messages');
    await page.locator('#main-message').fill('Send while I leave and return');
    await page.locator('#main-send').click();
    await request.requested;
    await page.locator('#random-link').click();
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

test(
  'keyboard opening a mobile thread moves focus into it; pointer, hash and live updates do not autofocus',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const root = await f.send(f.muse.token.token, 'A focused discussion', { thread_id: f.team.id });
    await page.setViewportSize({ width: 390, height: 844 });
    await f.start();
    await page.locator('#main-message').fill('Preserve the channel draft');
    const trigger = page.locator(`[data-action="open-topic"][data-id="${root.id}"]`);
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
    const reply = await f.send(f.grok.token.token, 'A new reply arrived', {
      thread_id: f.team.id,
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

test(
  'mobile navigation keeps Settings and Help accessible without the desktop header',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    for (let index = 0; index < 10; index++) {
      const agent = await f.api('/agents', f.owner.access_key, {
        name: `Fixture teammate ${index + 1}`,
      });
      await f.send(agent.token.token, 'A short conversation preview', {
        to: [f.owner.principal.id],
      });
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await f.start();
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
    status: 'Opening settings…',
    topbar: true,
  },
];

for (const reducedMotion of ['no-preference', 'reduce'])
  test(
    `workspace opening stays calm and hides incomplete content (${reducedMotion})`,
    { timeout: 45000 },
    async (t) => {
      const f = await fixture(t),
        { page, base, owner } = f;
      const compact = reducedMotion === 'reduce';
      const viewport = compact ? { width: 320, height: 640 } : { width: 1280, height: 900 };
      await page.setViewportSize(viewport);
      await page.emulateMedia({ reducedMotion });
      const session = await page.request.post(base + '/api/v1/session', {
        headers: { Origin: base },
        data: { access_key: owner.access_key },
      });
      assert.equal(session.status(), 200);
      await mkdir('test-results/browser', { recursive: true });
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
        const presentation = await loader.evaluate((element) => {
          const bounds = element.getBoundingClientRect(),
            animations = element.getAnimations({ subtree: true });
          return {
            x: bounds.x,
            y: bounds.y,
            width: bounds.width,
            height: bounds.height,
            background: getComputedStyle(element).backgroundColor,
            statusSize: getComputedStyle(element.querySelector('p')).fontSize,
            animationCount: animations.length,
            movingTargets: animations
              .filter((animation) =>
                animation.effect.getKeyframes().some((frame) => frame.transform || frame.translate),
              )
              .map(
                (animation) => animation.effect.target.closest('.workspace-loader-mark') !== null,
              ),
          };
        });
        assert.deepEqual(
          {
            x: presentation.x,
            y: presentation.y,
            width: presentation.width,
            height: presentation.height,
          },
          { x: 0, y: 0, ...viewport },
          entry.name + ' loader fills the viewport',
        );
        assert.equal(presentation.background, 'rgb(250, 250, 249)');
        assert.equal(presentation.statusSize, '13px');
        // Ten transform effects stay inside the nine-tile mark. Only Chat also
        // fades a skeleton. The text, page and the brand's layout box stay put.
        const extraFade = entry.name === 'workspace' ? 1 : 0;
        assert.equal(presentation.animationCount, compact ? 0 : 10 + extraFade);
        assert.deepEqual(presentation.movingTargets, compact ? [] : Array(10).fill(true));
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
          false,
        );
        await page.screenshot({
          path: `test-results/browser/${entry.name}-loader-${compact ? 'mobile-reduced-motion' : 'desktop'}.png`,
        });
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

test(
  'opening restores navigation when authentication or the service needs attention',
  { timeout: 45000 },
  async (t) => {
    const { page, base } = await fixture(t);
    for (const entry of workspaceEntryPoints) {
      for (const status of [401, 503]) {
        await page.route(
          '**/api/v1/me',
          (route) =>
            route.fulfill({
              status,
              contentType: 'application/json',
              body: JSON.stringify({
                error: status === 401 ? 'Unauthorized' : 'Temporarily unavailable',
              }),
            }),
          { times: 1 },
        );
        await page.goto(base + entry.path);
        // A signed-out person always lands on the one sign-in page; an outage stays on the page with Retry.
        await page
          .locator(status === 401 ? '#onboarding' : entry.auth)
          .waitFor({ state: 'visible' });
        if (status === 401) assert.equal(new URL(page.url()).pathname, '/manage.html', entry.name);
        assert.equal(await page.locator(entry.loader).isHidden(), true, entry.name);
        assert.equal(await page.locator(entry.content).isHidden(), true, entry.name);
        assert.equal(
          await page.locator('.topbar').isVisible(),
          true,
          entry.name + ' restores the normal sign-in navigation',
        );
      }
    }
  },
);
