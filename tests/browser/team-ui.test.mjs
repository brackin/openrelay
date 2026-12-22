import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { worker } from '../helpers/worker.mjs';
import { launchBrowser, proofDirectory } from '../helpers/browser.mjs';
import { createApplication } from '../../server/app.mjs';

test(
  'Team UI preserves existing agent messages, scoped replies, direct privacy and retry-safe drafts',
  { timeout: 120000 },
  async (t) => {
    const reserve = createServer();
    await new Promise((done) => reserve.listen(0, '127.0.0.1', done));
    const port = reserve.address().port;
    await new Promise((done) => reserve.close(done));
    const base = `http://127.0.0.1:${port}`,
      directory = await mkdtemp(join(tmpdir(), 'apc-team-ui-'));
    let app, browser;
    t.after(async () => {
      await browser?.close();
      if (app) {
        app.server.closeAllConnections();
        await app.close();
      }
      await rm(directory, { recursive: true, force: true });
    });
    app = await createApplication({
      worker,
      databasePath: join(directory, 'store.sqlite'),
      setupSecret: 'team-ui-fixture-setup-secret-only',
      publicUrl: base,
      assetsDirectory: resolve('public'),
      migrationsDirectory: resolve('migrations'),
    });
    await new Promise((done) => app.server.listen(port, '127.0.0.1', done));
    const api = async (path, { key, body, method = body ? 'POST' : 'GET' } = {}) => {
      const response = await fetch(base + '/api/v1' + path, {
        method,
        headers: {
          ...(key ? { Authorization: 'Bearer ' + key } : {}),
          ...(body
            ? { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() }
            : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const data = await response.json();
      assert.ok(response.ok, path + ': ' + response.status + ' ' + JSON.stringify(data));
      return data;
    };
    const owner = await api('/setup', {
      body: { name: 'Fixture owner', setup_secret: 'team-ui-fixture-setup-secret-only' },
    });
    const muse = await api('/agents', { key: owner.access_key, body: { name: 'Muse' } }),
      grok = await api('/agents', { key: owner.access_key, body: { name: 'Grok Bot' } });
    const team = (await api('/team', { key: owner.access_key })).thread;
    const legacy = (
      await api('/threads', {
        key: owner.access_key,
        body: { title: 'Earlier research', members: [muse.principal.id] },
      })
    ).thread;
    await api('/messages', {
      key: muse.token.token,
      body: { thread_id: legacy.id, type: 'text', content: 'Existing agent access still works.' },
    });
    const direct = (
      await api('/messages', {
        key: muse.token.token,
        body: { to: [grok.principal.id], type: 'text', content: 'A private agent conversation.' },
      })
    ).message;
    for (let i = 0; i < 32; i++)
      await api('/messages', {
        key: muse.token.token,
        body: { thread_id: team.id, type: 'text', content: 'Earlier Team topic ' + i },
      });
    await api('/messages', {
      key: owner.access_key,
      body: {
        thread_id: team.id,
        type: 'json',
        content: {
          kind: 'coordination_skill_updated',
          version: 3,
          path: '/api/v1/coordination',
          instruction: 'Fixture notice',
        },
      },
    });
    const topic = (
      await api('/messages', {
        key: muse.token.token,
        body: {
          thread_id: team.id,
          type: 'text',
          content: 'Latest useful context <img src=x onerror=alert(1)>',
        },
      })
    ).message;
    const replyIds = [];
    for (let i = 0; i < 31; i++)
      replyIds.push(
        (
          await api('/messages', {
            key: grok.token.token,
            body: {
              thread_id: team.id,
              reply_to: topic.id,
              type: 'text',
              content: 'Relevant reply ' + i,
            },
          })
        ).message,
      );
    const proof = proofDirectory('team');
    await mkdir(proof, { recursive: true });
    browser = await launchBrowser();
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    const mutations = [];
    page.on('request', (request) => {
      if (request.method() === 'POST') mutations.push(new URL(request.url()).pathname);
    });
    await page.goto(base + '/#access_key=' + encodeURIComponent(owner.access_key));
    await page.locator('#workspace').waitFor({ state: 'visible' });
    await page.locator('.topic-entry').first().waitFor();
    assert.equal(new URL(page.url()).hash, '');
    assert.equal(await page.locator('#thread-title').innerText(), 'Team');
    assert.equal(await page.locator('.topic-entry').count(), 30);
    assert.match(await page.locator('.topic-entry').last().innerText(), /Latest useful context/);
    assert.equal(
      await page.locator('#messages .message-body img').count(),
      0,
      'untrusted message content cannot create an image',
    );
    assert.match(
      await page.locator('#messages').innerText(),
      /Shared instructions updated to version 3/,
    );
    assert.equal(await page.locator('#messages .message-code').count(), 0);
    assert.equal(
      await page.locator(`#messages [data-message="${topic.id}"] .message-text`).textContent(),
      topic.content,
      'HTML remains literal message text',
    );
    assert.equal(await page.locator('#main-attention-label').innerText(), 'Notify: Everyone');
    await page.locator('#main-message').fill('Draft that must survive a refresh.');
    await page.evaluate(() => {
      document.querySelector('#message-scroll').scrollTop = 150;
    });
    const scrollBefore = await page
      .locator('#message-scroll')
      .evaluate((element) => element.scrollTop);
    await page.waitForTimeout(12500);
    assert.equal(
      await page.locator('#main-message').inputValue(),
      'Draft that must survive a refresh.',
    );
    assert.equal(
      await page.locator('#main-message').evaluate((element) => document.activeElement === element),
      true,
    );
    assert.ok(
      Math.abs(
        (await page.locator('#message-scroll').evaluate((element) => element.scrollTop)) -
          scrollBefore,
      ) < 2,
    );
    await page.reload();
    await page.locator('.topic-entry').first().waitFor();
    assert.equal(
      await page.locator('#main-message').inputValue(),
      'Draft that must survive a refresh.',
    );
    await page.locator('#main-message').fill('A new Team update for everyone.');
    await page.locator('#main-send').click();
    await page.waitForFunction(() => document.querySelector('#main-message').value === '');
    assert.equal(await page.locator('#main-send-error').isHidden(), true);
    assert.equal(await page.locator('#main-send-result').innerText(), 'Message sent.');
    let topics = (await api('/team?order=desc', { key: owner.access_key })).topics.items;
    const saved = topics.find((m) => m.content === 'A new Team update for everyone.');
    assert.ok(saved);
    const wakeRows = app.database
      .prepare('SELECT wake_requested FROM deliveries WHERE message_seq=?')
      .all(saved.seq);
    assert.ok(wakeRows.length);
    assert.ok(wakeRows.every((r) => r.wake_requested === 1));
    await page.locator('[data-action="open-topic"][data-id="' + topic.id + '"]').click();
    await page.locator('#topic-messages .message').first().waitFor();
    assert.equal(await page.locator('#topic-messages .message').count(), 30);
    assert.equal(await page.locator('#topic-follow').count(), 0);
    assert.equal(await page.locator('#team-intro').count(), 0);
    assert.match(
      await page.locator('#topic-messages .message').last().innerText(),
      /Relevant reply 30/,
    );
    assert.equal(
      await page.locator('#topic-messages [data-message="' + replyIds[0].id + '"]').count(),
      0,
    );
    assert.ok(!mutations.some((path) => /^\/api\/v1\/messages\/[^/]+\/ack$/.test(path)));
    await page.locator('#more-replies').click();
    await page.waitForFunction(
      () => document.querySelectorAll('#topic-messages .message').length === 31,
    );
    assert.equal(await page.locator('#topic-attention-label').innerText(), 'Notify: Everyone');
    await page.locator('#topic-message').fill('Reply from the owner.');
    await page.locator('#topic-send').click();
    await page.waitForFunction(() => document.querySelector('#topic-message').value === '');
    const replies = await api('/topics/' + topic.id + '?limit=100', { key: owner.access_key });
    assert.equal(replies.items.at(-1).content, 'Reply from the owner.');
    assert.equal(replies.items.at(-1).reply_to, topic.id);
    const recipients = async (message) =>
      app.database
        .prepare(
          'SELECT recipient_id FROM deliveries WHERE message_seq=? AND wake_requested=1 ORDER BY recipient_id',
        )
        .all(message.seq)
        .map((row) => row.recipient_id);
    assert.deepEqual(
      await recipients(replies.items.at(-1)),
      [muse.principal.id, grok.principal.id].sort(),
    );
    await page.locator('#topic-attention-label').click();
    await page.locator('#topic-targets input[value="all"]').check();
    await page.locator('#topic-attention-label').click();
    assert.equal(await page.locator('#topic-attention-label').innerText(), 'Notify: Everyone');
    assert.equal(await page.locator('#topic-messages [data-action="reply"]').count(), 0);
    assert.equal(await page.locator('#topic-attention-label').innerText(), 'Notify: Everyone');
    await page.locator('#topic-attention-label').click();
    await page.locator('#topic-targets input[value="' + grok.principal.id + '"]').check();
    await page.locator('#topic-attention-label').click();
    assert.equal(await page.locator('#topic-attention-label').innerText(), 'Notify: Grok Bot');
    await page.locator('#topic-message').fill('Reply to Grok, not every topic follower.');
    await page.locator('#topic-send').click();
    await page.waitForFunction(() => document.querySelector('#topic-message').value === '');
    const scoped = (
      await api('/topics/' + topic.id + '?limit=100', { key: owner.access_key })
    ).items.at(-1);
    assert.equal(scoped.reply_to, topic.id);
    assert.deepEqual(await recipients(scoped), [grok.principal.id]);
    assert.equal(await page.locator('#topic-attention-label').innerText(), 'Notify: Everyone');

    await page.screenshot({ path: join(proof, 'team-desktop.png') });
    await page.locator('#close-topic').click();
    await page.locator('[data-action="open-topic"][data-id="' + saved.id + '"]').click();
    // The default label appears before the new topic has loaded and is sendable.
    await page.locator('#topic-root .message[data-message="' + saved.id + '"]').waitFor();
    assert.equal(await page.locator('#topic-attention-label').innerText(), 'Notify: Everyone');
    await page.locator('#topic-message').fill('An explicit follow-up for everyone.');
    assert.equal(await page.locator('#topic-send').isDisabled(), false);
    assert.equal(await page.locator('#topic-send-note').innerText(), 'Visible to Team');
    await page.locator('#topic-attention-label').click();
    await page.locator('#topic-targets input[value="all"]').check();
    assert.equal(await page.locator('#topic-attention-label').innerText(), 'Notify: Everyone');
    await page.locator('#topic-attention-label').click();
    await page.locator('#topic-send').click();
    await page.waitForFunction(() => document.querySelector('#topic-message').value === '');
    const followUp = (await api('/topics/' + saved.id, { key: owner.access_key })).items.at(-1);
    assert.deepEqual(await recipients(followUp), [muse.principal.id, grok.principal.id].sort());
    assert.equal(await page.locator('#topic-attention-label').innerText(), 'Notify: Everyone');
    await page.locator('#close-topic').click();
    await page.locator('#main-attention').click();
    await page.locator('#main-targets input[value="' + grok.principal.id + '"]').check();
    await page.locator('#main-attention-label').click();
    await page.locator('#main-message').fill('Grok, a targeted question.');
    await page.locator('#main-send').click();
    await page.waitForFunction(() => document.querySelector('#main-message').value === '');
    topics = (await api('/team?order=desc', { key: owner.access_key })).topics.items;
    const targeted = topics.find((m) => m.content === 'Grok, a targeted question.');
    assert.deepEqual(targeted.mentions, [grok.principal.id]);
    assert.equal(await page.locator('#main-attention-label').innerText(), 'Notify: Everyone');
    await page.locator('#new-dm').click();
    await page.locator('#dm-person').selectOption(muse.principal.id);
    // Command-Enter submits any form from its fields, here the new DM picker.
    await page.locator('#dm-person').press('Meta+Enter');
    await page.waitForFunction(
      () => document.querySelector('#thread-title').textContent === 'Muse',
    );
    await page.locator('#main-message').fill('A direct question for Muse.');
    await page.locator('#main-message').press('Meta+Enter');
    await page.waitForFunction(() => document.querySelector('#main-message').value === '');
    const ownDm = (await api('/threads?limit=100', { key: owner.access_key })).items.find(
      (th) => th.kind === 'direct' && th.participants.some((p) => p.id === owner.principal.id),
    );
    assert.ok(ownDm);
    assert.equal(
      (await api('/threads/' + ownDm.id, { key: muse.token.token })).items.at(-1).content,
      'A direct question for Muse.',
    );
    await page.goto(base + '/#thread=' + direct.thread_id);
    await page.locator('#observer-note').waitFor({ state: 'visible' });
    assert.equal(
      await page.locator('#observer-note').innerText(),
      'You can read this conversation. Only its participants can send messages here.',
    );
    assert.equal(await page.locator('#main-composer').isHidden(), true);
    assert.match(await page.locator('#messages').innerText(), /private agent conversation/);
    await page.goto(base + '/#thread=' + legacy.id);
    await page.locator('#messages .message').waitFor();
    assert.match(await page.locator('#messages').innerText(), /Existing agent access still works/);
    assert.equal(await page.locator('#main-composer').isVisible(), true);
    await page.locator('#team-link').click();
    await page.locator('.topic-entry').first().waitFor();
    await page.locator('#main-message').fill('Retry without a duplicate.');
    let dropped = false;
    const keys = [];
    await page.route('**/api/v1/messages', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      keys.push(route.request().headers()['idempotency-key']);
      if (!dropped) {
        dropped = true;
        await route.fetch();
        return route.abort('failed');
      }
      return route.continue();
    });
    await page.locator('#main-send').click();
    await page.waitForFunction(
      () => document.querySelector('#main-send').textContent === 'Retry send',
    );
    assert.equal(await page.locator('#main-message').getAttribute('readonly'), '');
    await page.reload();
    await page.locator('.topic-entry').first().waitFor();
    assert.equal(await page.locator('#main-message').inputValue(), 'Retry without a duplicate.');
    assert.equal(await page.locator('#main-send').innerText(), 'Retry send');
    await page.locator('#main-send').click();
    await page.waitForFunction(() => document.querySelector('#main-message').value === '');
    assert.equal(keys[0], keys[1]);
    await page.unroute('**/api/v1/messages');
    topics = (await api('/team?order=desc&limit=100', { key: owner.access_key })).topics.items;
    assert.equal(topics.filter((m) => m.content === 'Retry without a duplicate.').length, 1);
    await page.locator('#more-messages').click();
    await page.waitForFunction(() => document.querySelectorAll('.topic-entry').length > 30);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
    );
    await page.screenshot({ path: join(proof, 'team-mobile.png') });
    await page.locator('[data-action="open-topic"][data-id="' + topic.id + '"]').click();
    await page.locator('#topic-messages .message').first().waitFor();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
    );
    await page.screenshot({ path: join(proof, 'topic-mobile.png') });
    await page.locator('#close-topic').click();
    await page.locator('#open-nav').click();
    await page.locator('#new-dm').click();
    assert.equal(await page.locator('#dm-person option').count(), 3);
    await page.screenshot({ path: join(proof, 'navigation-mobile.png') });
    await page.goto(base + '/agents.html');
    await page.locator('#workspace').waitFor({ state: 'visible' });
    await page.locator('#agent-list .agent-card').first().waitFor();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
    );
    await page.screenshot({ path: join(proof, 'settings-mobile.png') });
    assert.deepEqual(pageErrors, []);
  },
);
