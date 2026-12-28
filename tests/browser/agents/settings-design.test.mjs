import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  browserTest,
  nativeBrowserFixture,
  waitForAppIdle,
} from '../../helpers/native-browser.mjs';
import { assertNoHorizontalOverflow } from '../../helpers/browser.mjs';

test('Settings follows the chat typography and navigation layout', async (t) => {
  const f = await nativeBrowserFixture(t);
  const { page, muse } = f;
  await f.send(muse, 'A short message.');
  await page.setViewportSize({ width: 1260, height: 810 });
  await f.start();
  const type = (selector) =>
    page
      .locator(selector)
      .first()
      .evaluate((node) => {
        const style = getComputedStyle(node);
        return [
          style.fontFamily,
          style.fontSize,
          style.fontWeight,
          style.letterSpacing,
          style.lineHeight,
        ];
      });
  const width = (selector) => page.locator(selector).evaluate((node) => node.offsetWidth);
  await page.locator('#messages .message-text').first().waitFor();
  const title = await type('#thread-title');
  const brand = await type('.sidebar-top .brand');
  const rail = await width('#sidebar');
  const body = await type('#messages .message-text');
  await page.setViewportSize({ width: 390, height: 844 });
  const phoneBody = await type('#messages .message-text');
  assert.deepEqual(phoneBody, body);
  assert.deepEqual(await type('#thread-title'), title);
  assert.equal(
    title[1],
    (await type('#team-link'))[1],
    'the channel title uses the navigation size',
  );
  assert.equal((await type('#messages .message-meta strong'))[1], body[1]);
  assert.equal((await type('#main-message'))[1], body[1], 'same reading and writing size');

  await page.goto(f.base + '/agents.html#instructions');
  await page.locator('.instruction-preview p').first().waitFor();
  assert.deepEqual(await type('.instruction-preview p'), phoneBody);
  assert.equal(
    await page.locator('.settings-nav').evaluate((node) => getComputedStyle(node).flexDirection),
    'row',
  );
  await page.setViewportSize({ width: 1260, height: 810 });
  assert.deepEqual(await type('#page-title'), title);
  assert.deepEqual(await type('.topbar .brand'), brand);
  assert.deepEqual(await type('.instruction-preview p'), body);
  assert.equal(await width('.settings-rail'), rail);
  await page.locator('.settings-identity').click();
  await page.locator('#access').waitFor();
  assert.equal(await page.locator('#access-tab').getAttribute('aria-current'), 'page');
  await page.getByRole('link', { name: 'Chat', exact: true }).click();
  await page.locator('#main-message').waitFor();
});

browserTest(
  'agent details keep identity, profile and connection in one place',
  { timeout: 30000 },
  async ({ page, muse, start, base, api, owner }) => {
    await start();
    await page.goto(base + '/agents.html');
    await page.locator('.agent-card').first().waitFor();
    assert.equal(await page.locator('#instructions').isHidden(), true);
    assert.equal(await page.locator('#connect-dialog').isHidden(), true);
    assert.equal(
      await page.locator('#browser-push').isHidden(),
      true,
      'browser notifications appear once, in Workspace',
    );
    await page.locator(`[data-agent-id="${muse.principal.id}"]`).click();
    await page.locator('#agent-edit summary').click();
    await page.locator('#agent-profile-name').fill('Muse personal');
    await page.getByRole('button', { name: 'Initials icon', exact: true }).click();
    assert.equal(
      await page.locator('.agent-permissions').count(),
      0,
      'agents carry no delegated owner permissions',
    );
    await page.locator('#agent-profile-save').click();
    await page.waitForFunction(
      () => document.querySelector('#agent-profile-result').textContent === 'Changes saved.',
    );
    const people = await api('/principals', owner.access_key),
      changed = people.items.find((item) => item.id === muse.principal.id);
    assert.equal(changed.name, 'Muse personal');
    assert.equal(changed.avatar, null);
    assert.equal(
      (await api('/me', muse.token.token)).principal.id,
      muse.principal.id,
      'editing a profile preserves existing agent authentication',
    );
    await page.locator('#agent-detail-wake').click();
    await page.locator('#wake-dialog').waitFor();
    assert.match(
      await page.locator('#wake-behavior').innerText(),
      /Messages wait for the next check/,
    );
    assert.equal(
      (await api('/agents/' + muse.principal.id + '/native-wake', owner.access_key)).configured,
      false,
      'viewing setup does not turn on notifications',
    );
    await page.locator('#wake-close').click();
    await page.locator('#agent-detail-close').click();
    await page.setViewportSize({ width: 390, height: 844 });
    await assertNoHorizontalOverflow(page);
    assert.ok(
      (await page.evaluate(() => document.documentElement.scrollHeight)) < 1500,
      'three-agent overview stays compact',
    );
  },
);

browserTest(
  'shared instructions preview is safe and deliberate edits can be cancelled or saved',
  { timeout: 30000 },
  async ({ page, start, base, api, owner }) => {
    await start();
    await page.goto(base + '/agents.html#instructions');
    await page.locator('#skill-preview').waitFor();
    assert.equal(await page.locator('#skill-editing').isHidden(), true);
    const original = await page.locator('#skill-instructions').inputValue();
    await page.locator('#edit-skill').click();
    await page.locator('#skill-instructions').fill('A draft to discard.');
    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('#cancel-skill').click();
    assert.equal(await page.locator('#skill-instructions').inputValue(), original);
    assert.equal(await page.locator('#skill-editing').isHidden(), true);
    await page.locator('#edit-skill').click();
    const text =
      '# Collaborate\n\n- Share useful updates\n\n<img src=x onerror="window.injected=true">';
    await page.locator('#skill-instructions').fill(text);
    await page.locator('#save-skill').click();
    await page.waitForFunction(() =>
      document.querySelector('#save-result').textContent.includes('saved'),
    );
    assert.equal(await page.locator('#skill-editing').isHidden(), true);
    assert.match(await page.locator('#skill-preview').innerText(), /<img src=x/);
    assert.equal(await page.locator('#skill-preview img').count(), 0);
    assert.equal(await page.evaluate(() => window.injected), undefined);
    assert.equal((await api('/coordination', owner.access_key)).instructions, text);
  },
);

// The one owner path for adding an agent: Settings creates an invitation, the agent redeems it, and it shows access separately from pickup.
browserTest(
  'approving a Settings invitation grants access without implying an inbox check',
  { timeout: 30000 },
  async ({ page, start, base, api, owner }) => {
    await start();
    await page.goto(base + '/agents.html');
    await page.locator('.agent-card').first().waitFor();
    await page.locator('#add-agent').click();
    await page.locator('#connect-dialog').waitFor();
    await page.click('[data-host="mcp"]');
    await page.locator('#setup-alternative').click();
    await page.locator('#new-invitation').click();
    await page.locator('#agent-name').fill('Hermes');
    await page.locator('#create-agent').click();
    await page.locator('#invitation').waitFor();
    const packet = await page.locator('#invitation-packet').inputValue();
    const code = packet.match(/#agent-invite=(agp_[\w-]+)/)[1];
    assert.ok(packet.includes(`join --invite '${base}/#agent-invite=${code}' --manual`));
    assert.equal(await page.isVisible('#setup-address'), false);
    const hermes = (await api('/principals', owner.access_key)).items.find(
      (item) => item.name === 'Hermes',
    );
    await page.waitForFunction(
      (id) =>
        [...document.querySelectorAll('#setup-agent option')].some((option) => option.value === id),
      hermes.id,
    );
    assert.equal(await page.inputValue('#setup-agent'), hermes.id);
    assert.equal(await page.locator('#setup-status').innerText(), 'Waiting for Hermes to join');
    assert.equal(await page.locator('#setup-notifications').isVisible(), false);
    const token = 'agt_' + crypto.randomUUID().replaceAll('-', '');
    const tokenHash = Buffer.from(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)),
    ).toString('hex');
    assert.equal(
      (await api('/pairings/request', null, { code, token_hash: tokenHash })).pairing.status,
      'approved',
    );
    await page.locator('#setup-details > summary').click();
    await page.locator('#setup-refresh').click();
    await page.locator('#setup-test').waitFor();
    assert.equal(await page.innerText('#setup-status'), 'Hermes connected');
    assert.equal(await page.textContent('#setup-activity'), 'Waiting for first inbox check');
    assert.equal(await page.locator('#setup-notifications').isVisible(), true);
    assert.equal((await page.locator(`[data-agent-id="${hermes.id}"]`).count()) > 0, true);
    assert.equal((await api('/me', token)).principal.id, hermes.id);
    assert.equal(await page.isVisible('#advanced-connections'), false);
  },
);

browserTest('Chat and Settings share default, saved and fallback avatars', async (f) => {
  const { page, muse, grok, codex } = f;
  await f.start();
  const headerIcon = (person) =>
    page.locator(`#thread-avatars [data-person-id="${person.id}"] .avatar`);
  const settingsIcon = (person) =>
    page
      .locator('.agent-card')
      .filter({ has: page.locator(`[data-agent-id="${person.id}"]`) })
      .locator('.avatar')
      .first();
  const fallback = (icon) =>
    icon.evaluate((node) => ({
      text: node.textContent,
      background: getComputedStyle(node).backgroundColor,
      color: getComputedStyle(node).color,
      hidden: node.getAttribute('aria-hidden'),
    }));
  for (const [person, preset] of [
    [muse.principal, 'muse'],
    [grok.principal, 'grok'],
  ]) {
    assert.equal(
      await headerIcon(person).locator('img').getAttribute('src'),
      '/avatars/' + preset + '.svg',
    );
  }
  assert.equal(await headerIcon(codex.principal).locator('img').count(), 0);
  assert.equal(await headerIcon(codex.principal).innerText(), 'C');
  const codexAppearance = await fallback(headerIcon(codex.principal));
  await page.goto(f.base + '/agents.html');
  await page.locator('.agent-card').first().waitFor();
  assert.deepEqual(await fallback(settingsIcon(codex.principal)), codexAppearance);
  assert.equal(
    await settingsIcon(muse.principal).locator('img').getAttribute('src'),
    '/avatars/muse.svg',
  );
  const upload =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jBc8AAAAASUVORK5CYII=';
  for (const [person, avatar] of [
    [muse.principal, 'preset:dots'],
    [grok.principal, upload],
  ]) {
    const response = await page.request.patch(`${f.base}/api/v1/principals/${person.id}`, {
      headers: { Origin: f.base },
      data: { avatar },
    });
    assert.equal(response.ok(), true);
  }
  const sent = await f.send(muse, 'The same saved icon follows this message.', {
    notify: 'all',
  });
  await page.reload();
  await page.locator('.agent-card').first().waitFor();
  assert.equal(
    await settingsIcon(muse.principal).locator('img').getAttribute('src'),
    '/avatars/dots.svg',
    'saved preset is available without opening details',
  );
  assert.equal(await settingsIcon(grok.principal).locator('img').getAttribute('src'), upload);
  await page.goto(f.base + '/');
  await page.locator('#workspace').waitFor();
  await waitForAppIdle(page);
  assert.equal(
    await headerIcon(muse.principal).locator('img').getAttribute('src'),
    '/avatars/dots.svg',
  );
  assert.equal(await headerIcon(grok.principal).locator('img').getAttribute('src'), upload);
  assert.equal(
    await page
      .locator(`.message[data-message="${sent.id}"] > .person-avatar img`)
      .getAttribute('src'),
    '/avatars/dots.svg',
  );
  assert.deepEqual(await fallback(headerIcon(codex.principal)), codexAppearance);

  await page.goto(f.base + '/agents.html');
  await page.locator('.agent-card').first().waitFor();
  await page.locator(`[data-agent-id="${muse.principal.id}"]`).click();
  await page.locator('#agent-edit summary').click();
  await page.getByRole('button', { name: 'Initials icon', exact: true }).click();
  await page.locator('#agent-profile-save').click();
  await page.waitForFunction(
    () => document.querySelector('#agent-profile-result').textContent === 'Changes saved.',
  );
  assert.equal(
    (await f.api('/me', muse.token.token)).principal.avatar,
    null,
    'resetting the icon persists an explicit null',
  );
  await page.locator('#agent-detail-close').click();
  await page.locator(`[data-agent-id="${codex.principal.id}"]`).click();
  await page.locator('#agent-edit summary').click();
  await page.locator('#agent-profile-name').fill('Dot');
  await page.locator('#agent-profile-save').click();
  await page.waitForFunction(
    () => document.querySelector('#agent-profile-result').textContent === 'Changes saved.',
  );
  const renamed = (await f.api('/me', codex.token.token)).principal;
  assert.equal(
    renamed.id,
    codex.principal.id,
    'renaming preserves the existing identity and authentication',
  );
  assert.equal(renamed.name, 'Dot');
  await page.goto(f.base + '/');
  await page.locator('#workspace').waitFor();
  await waitForAppIdle(page);
  assert.equal(await headerIcon(muse.principal).innerText(), 'M');
  assert.equal(await headerIcon(muse.principal).locator('img').count(), 0);
  assert.equal(
    await page.locator(`.message[data-message="${sent.id}"] > .person-avatar`).innerText(),
    'M',
  );
  assert.deepEqual(
    await fallback(headerIcon(codex.principal)),
    { ...codexAppearance, text: 'D' },
    'renaming updates initials without changing the identity color',
  );
});

browserTest(
  'Settings, Access and Help keep touch targets and forms usable on tablets and narrow windows',
  async (f) => {
    await f.start();
    const cookies = await f.page.context().cookies();
    for (const options of [
      { viewport: { width: 820, height: 1000 }, hasTouch: true },
      { viewport: { width: 320, height: 740 } },
    ]) {
      const context = await f.browser.newContext(options);
      await context.addCookies(cookies);
      const page = await context.newPage(),
        errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      const touchTarget = async (selector) => {
        const element = page.locator(selector).first();
        await element.waitFor();
        assert.ok(
          await element.evaluate((node) => node.offsetHeight >= 44),
          `${selector} needs a full touch target at ${options.viewport.width}px`,
        );
      };
      const fits = async () =>
        await assertNoHorizontalOverflow(page, `Page overflows at ${options.viewport.width}px`);
      try {
        await page.goto(f.base + '/agents.html');
        await page.locator('.agent-card').first().waitFor();
        await fits();
        await touchTarget('.agent-name-button');
        await touchTarget('.settings-nav a');
        await touchTarget('.settings-chat');
        await page.locator('#add-agent').click();
        await page.locator('#connect-dialog').waitFor();
        await touchTarget('[data-host="mcp"]');
        await page.click('[data-host="mcp"]');
        await touchTarget('#setup-agent');
        await touchTarget('#copy-mcp');
        assert.equal(await page.getByRole('button', { name: 'Copy address' }).isVisible(), true);
        await touchTarget('#setup-alternative');
        await page.keyboard.press('Escape');
        await page.goto(f.base + '/agents.html#access');
        await page.locator('#access').waitFor();
        await fits();
        assert.equal(await page.locator('.show-disabled').isHidden(), true, 'no disabled people');
        await touchTarget('#edit-account');
        await touchTarget('.access-keys>summary');
        await page.locator('.access-keys summary').click();
        await page.locator('#create-key').click();
        await page.locator('#field-label').waitFor();
        await touchTarget('#field-label');
        if (options.viewport.width === 320)
          assert.ok(
            await page
              .locator('#field-label')
              .evaluate((node) => parseFloat(getComputedStyle(node).fontSize) >= 16),
            'Phone text inputs avoid automatic zoom',
          );
        await page.keyboard.press('Escape');
        await page.goto(f.base + '/guide.html');
        await page.locator('.help-content').waitFor();
        await fits();
        await touchTarget('.help-contents a');
        await touchTarget('.help-developers summary');
        await touchTarget('.help-footer a');
        await page.locator('.help-contents a').first().click();
        assert.ok(
          await page.evaluate(
            () => !!document.getElementById(decodeURIComponent(location.hash.slice(1))),
          ),
          'Help contents still target the document',
        );
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    }
  },
);

test('Help shares the workspace rail and follows the section in view', async (t) => {
  const f = await nativeBrowserFixture(t);
  const { page } = f;
  await page.setViewportSize({ width: 1260, height: 810 });
  await f.start();
  const side = await page.locator('#sidebar').boundingBox();
  await page.goto(f.base + '/guide.html');
  const guide = await page.locator('.help-sidebar').boundingBox();
  assert.equal(guide.width, side.width);
  assert.equal(guide.x, side.x);
  const link = page.locator('.help-contents a[href="#inbox-and-notifications"]');
  await link.click();
  await page
    .locator('.help-contents a[href="#inbox-and-notifications"][aria-current="location"]')
    .waitFor();
  const heading = await page.locator('#inbox-and-notifications').boundingBox();
  const bar = await page.locator('.topbar').boundingBox();
  assert.ok(heading.y >= bar.y + bar.height && heading.y < 100);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.locator('.help-contents li:last-child a[aria-current="location"]').waitFor();

  // Both sections fit at once. Keyboard navigation still changes the active link.
  await page.setViewportSize({ width: 1260, height: 1200 });
  await page.goto(f.base + '/product.html');
  const sections = page.locator('.help-contents a');
  for (const section of [sections.last(), sections.first()]) {
    await section.press('Enter');
    await page.waitForFunction(
      () =>
        document.querySelector('.help-contents a[aria-current="location"]')?.hash ===
          location.hash && location.hash !== '',
    );
    assert.equal(await section.getAttribute('aria-current'), 'location');
  }
});

test('phone setup advances the current step and keeps instructions actions in view', async (t) => {
  const f = await nativeBrowserFixture(t);
  const { page, muse } = f;
  await page.setViewportSize({ width: 390, height: 810 });
  await f.start();
  await page.goto(f.base + '/agents.html');
  await page.click('#add-agent');
  assert.equal(await page.isVisible('#host-picker'), true);
  await page.click('[data-host="hermes"]');
  assert.equal(await page.isVisible('#host-picker'), false);
  assert.equal(await page.isVisible('#agent-name:focus'), true);
  assert.deepEqual(await page.locator('#connect-dialog .primary:visible').allTextContents(), [
    'Create setup prompt',
  ]);
  await page.keyboard.press('Escape');
  await page.locator('[data-agent-id="' + muse.principal.id + '"]').click();
  await page.click('#agent-instructions summary');
  await page.waitForSelector('#role-text:enabled');
  const box = (selector) => page.locator(selector).boundingBox();
  const dialog = await box('#agent-dialog');
  const close = await box('#agent-detail-close');
  const checkSave = async () => {
    const save = await box('#role-save');
    const bounds = await box('#agent-dialog');
    assert.ok(
      save.y + save.height <= bounds.y + bounds.height,
      'Save fits inside the visible dialog',
    );
  };
  assert.ok(
    close.y >= dialog.y && close.y + close.height <= (await box('#agent-instructions summary')).y,
  );
  await checkSave();
  await page.setViewportSize({ width: 1160, height: 768 });
  await checkSave();
  await page.setViewportSize({ width: 320, height: 640 });
  await checkSave();
  assert.ok(
    await page.locator('#agent-dialog').evaluate((node) => node.scrollWidth <= node.clientWidth),
  );
});

browserTest(
  'switching Settings sections starts at the heading and preserves instruction drafts',
  async (f) => {
    const { page, base, api, owner } = f;
    for (let n = 0; n < 8; n++) await api('/agents', owner.access_key, { name: `Studio ${n}` });
    await page.setViewportSize({ width: 1200, height: 640 });
    await f.start();
    await page.goto(base + '/agents.html');
    await page.locator('.agent-card').first().waitFor();
    const open = async (tab, section) => {
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      assert.ok(await page.evaluate(() => scrollY > 100));
      await page.locator(tab).press('Enter');
      await page.locator(section).waitFor();
      assert.equal(await page.evaluate(() => scrollY), 0);
      assert.ok(await page.locator(section).evaluate((panel) => panel === document.activeElement));
    };
    await open('#instructions-tab', '#instructions');
    await open('#agents-tab', '#agents-section');
    await open('#instructions-tab', '#instructions');
    await page.locator('#edit-skill').click();
    await page.locator('#skill-instructions').fill('Review new releases with the team.');
    await page.locator('#agents-tab').click();
    await page.locator('#agents-section').waitFor();
    await open('#instructions-tab', '#instructions');
    assert.equal(
      await page.locator('#skill-instructions').inputValue(),
      'Review new releases with the team.',
    );
  },
);

browserTest(
  'agent tools stay under the pointer when expanded and short screens keep Save in view',
  async (f) => {
    const { page, base } = f;
    await f.start();
    await page.goto(base + '/agents.html');
    await page.locator('.agent-card').first().waitFor();
    await page.evaluate(() => document.fonts.ready);
    for (const width of [1280, 390, 320]) {
      await page.setViewportSize({ width, height: 680 });
      const toggle = page.locator('#cli-updates summary');
      const before = await toggle.boundingBox();
      await toggle.click();
      await page.locator('#cli-self-update').waitFor();
      const after = await toggle.boundingBox();
      assert.ok(
        Math.abs(after.x - before.x) <= 1 && Math.abs(after.y - before.y) <= 1,
        `Stable disclosure at ${width}px`,
      );
      await toggle.click();
    }
    await page.locator('#instructions-tab').click();
    await page.locator('#edit-skill').click();
    await page.locator('#skill-instructions').fill('Review new releases with the team.');
    for (const width of [320, 390, 1280]) {
      await page.setViewportSize({ width, height: 680 });
      await assertNoHorizontalOverflow(page);
      for (const selector of ['#skill-instructions', '#save-skill', '#cancel-skill']) {
        const field = page.locator(selector);
        const visible = await field.evaluate((node) => {
          const { top, bottom, left, width, height } = node.getBoundingClientRect();
          return (
            top >= 0 &&
            bottom <= innerHeight &&
            node.contains(document.elementFromPoint(left + width / 2, top + height / 2))
          );
        });
        assert.ok(visible, `${selector} is visible at ${width}px`);
      }
    }
  },
);
