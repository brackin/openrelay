import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  browserTest,
  holdRequest,
  routeOnce,
  waitForAppIdle,
} from '../../helpers/native-browser.mjs';

async function settings(f, view = 'access') {
  await f.signIn();
  await f.page.goto(f.base + '/agents.html#' + view);
  await f.page.locator('#workspace').waitFor();
}

browserTest(
  'history export includes the directory even if the Settings roster has not loaded',
  async (f) => {
    const { page, owner, muse } = f;
    const sent = [];
    for (let index = 0; index < 100; index++) sent.push((await f.send(owner, 'Entry ' + index)).id);
    const message = await f.send(muse, 'Export this row');
    sent.push(message.id);
    const held = await holdRequest(page, '**/api/v1/principals', { afterFetch: true });
    await settings(f);
    await held.requested;
    try {
      const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 5000 }),
        page.click('#export-history'),
      ]);
      const history = JSON.parse(await readFile(await download.path(), 'utf8'));
      assert.ok(history.principals.some(({ id }) => id === owner.principal.id));
      assert.ok(history.principals.some(({ id }) => id === muse.principal.id));
      assert.deepEqual(
        history.messages.map(({ id }) => id),
        sent,
      );
      assert.ok(history.threads.some(({ id }) => id === message.thread_id));
      assert.ok(!JSON.stringify(history).includes(owner.access_key));
    } finally {
      held.release();
    }
  },
);

browserTest(
  'a stuck message cursor stops the export without saving an incomplete download',
  async (f) => {
    const { page } = f;
    await settings(f);
    await waitForAppIdle(page);
    let reads = 0,
      downloads = 0;
    page.on('download', () => downloads++);
    await page.route('**/api/v1/export?*', (route) => {
      reads++;
      return route.fulfill({ json: { items: [], next_cursor: '0', has_more: reads === 1 } });
    });
    await page.click('#export-history');
    await page.locator('#toast').waitFor({ timeout: 4000 });
    assert.equal(reads, 1);
    assert.match(await page.textContent('#toast'), /export.*(retry|try again)|couldn.t.*export/i);
    assert.equal(downloads, 0);
    assert.ok(await page.isEnabled('#export-history'));
  },
);

for (const kind of ['key', 'invitation']) {
  browserTest(
    'retrying a lost ' + kind + ' response creates just one credential and shows how to revoke it',
    async (f) => {
      const { page, api, owner } = f;
      const key = kind === 'key',
        path = key ? '/tokens' : '/invites';
      await settings(f);
      await waitForAppIdle(page);
      if (key) {
        await page.click('#access-keys summary');
        await page.click('#create-key');
        await page.fill('#field-label', 'Interrupted save');
      }
      const before = (await api(path, owner.access_key)).items.length;
      const attempts = [];
      await page.route('**/api/v1' + path, async (route) => {
        if (route.request().method() !== 'POST') return route.continue();
        attempts.push(route.request().headers()['idempotency-key']);
        if (attempts.length > 1) return route.continue();
        const response = await route.fetch();
        assert.equal(response.status(), 201);
        await route.abort();
      });
      const create = page.locator(key ? '#modal-submit' : '#invite-human');
      const error = page.locator(key ? '#modal-error' : '#toast');
      await create.click();
      await error.waitFor({ timeout: 4000 });
      if (!key) {
        await page.reload();
        await page.locator('#invite-human').waitFor();
      }
      await create.click();
      await waitForAppIdle(page);
      assert.equal((await api(path, owner.access_key)).items.length, before + 1);
      assert.equal(attempts.length, 2);
      assert.ok(attempts[0] && attempts[0] === attempts[1]);
      assert.equal(
        await page.evaluate(
          (id) => sessionStorage.getItem('openrelay-credential-requests:' + id),
          owner.principal.id,
        ),
        null,
      );
      assert.equal(await page.locator('#field-secret').count(), 0);
      assert.match(await error.textContent(), /revoke/i);
      assert.match(
        await page.textContent(key ? '#token-list' : '#invite-list'),
        key ? /Interrupted save/ : /Waiting to be accepted/,
      );
    },
  );
}

browserTest(
  'an incomplete one-time response cannot offer a missing key or invitation for copying',
  async (f) => {
    const { page } = f;
    await settings(f);
    await waitForAppIdle(page);
    await page.click('#access-keys summary');
    await page.click('#create-key');
    await page.fill('#field-label', 'See list');
    await routeOnce(page, '**/api/v1/tokens', (route) =>
      route.fulfill({ status: 201, json: { token: { id: 'tok_123' } } }),
    );
    await page.click('#modal-submit');
    await waitForAppIdle(page);
    assert.equal(await page.locator('#field-secret').count(), 0);
    assert.match(await page.textContent('#modal-error'), /key/i);
    await page.click('#modal-close');
    await routeOnce(page, '**/api/v1/invites', (route) =>
      route.fulfill({ status: 201, json: { invite: { id: 'inv_123' } } }),
    );
    await page.click('#invite-human');
    await waitForAppIdle(page);
    assert.equal(await page.locator('#field-secret').count(), 0);
    assert.match(await page.textContent('#toast'), /invitation/i);
  },
);

browserTest(
  'an unrelated shared policy response cannot overwrite a draft or report a successful save',
  async (f) => {
    const { page, owner, api } = f;
    await settings(f, 'instructions');
    await page.waitForFunction(() => !!document.querySelector('#skill-instructions').value);
    const original = await api('/coordination', owner.access_key);
    await page.click('#edit-skill');
    const draft = 'Read every handoff before sending the summary.';
    await page.fill('#skill-instructions', draft);
    await routeOnce(page, '**/api/v1/coordination', (route) =>
      route.fulfill({
        json: {
          ...original,
          version: original.version + 1,
          created: true,
          instructions: 'A different policy',
        },
      }),
    );
    await page.click('#save-skill');
    await waitForAppIdle(page);
    assert.equal(await page.inputValue('#skill-instructions'), draft);
    assert.equal(await page.isVisible('#skill-instructions'), true);
    assert.match(await page.textContent('#page-error'), /confirm/i);
    await page.reload();
    await page.locator('#skill-instructions').waitFor({ timeout: 5000 });
    assert.equal(await page.inputValue('#skill-instructions'), draft);
    await page.click('#save-skill');
    await page.locator('#save-result').waitFor();
    assert.equal((await api('/coordination', owner.access_key)).instructions, draft);
  },
);

browserTest(
  'a truncated agent save keeps the role and voice until both values have been confirmed',
  async (f) => {
    const { page, owner, api, muse } = f;
    await settings(f, 'agent=' + muse.principal.id);
    await page.click('#agent-instructions summary');
    await page.locator('#role-text:enabled').waitFor();
    const path = '/agents/' + muse.principal.id + '/instructions';
    await page.fill('#role-text', 'Review handoffs');
    await page.fill('#voice-text', 'Keep it brief');
    await routeOnce(page, '**/api/v1' + path, (route) =>
      route.fulfill({ json: { version: 1, instructions: 'Review handoffs' } }),
    );
    await page.click('#role-save');
    await waitForAppIdle(page);
    assert.equal(await page.inputValue('#voice-text'), 'Keep it brief');
    assert.match(await page.textContent('#role-status'), /confirm/i);
    assert.equal(await page.isEnabled('#role-save'), true);
    await page.click('#role-save');
    await waitForAppIdle(page);
    const saved = await api(path, owner.access_key);
    assert.equal(saved.instructions, 'Review handoffs');
    assert.equal(saved.voice, 'Keep it brief');
  },
);
