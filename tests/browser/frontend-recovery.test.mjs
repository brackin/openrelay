import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { launchBrowser } from '../helpers/browser.mjs';

async function fixture(t) {
  const owner = { id: 'owner', name: 'Owner', kind: 'owner', active: 1 };
  const muse = { id: 'muse', name: 'Muse', kind: 'agent', active: 1 };
  const grok = { id: 'grok', name: 'Grok', kind: 'agent', active: 1 };
  const team = { id: 'thr_team', kind: 'team', title: 'Team', members: [owner, muse, grok] };
  const threads = [
    team,
    { id: 'dm_muse', kind: 'direct', members: [owner, muse] },
    { id: 'dm_grok', kind: 'direct', members: [owner, grok] },
  ];
  const topics = ['a', 'b'].map((id, index) => ({
    id,
    seq: index + 1,
    sender_id: muse.id,
    thread_id: team.id,
    type: 'text',
    content: 'Topic ' + id,
    created_at: '2026-11-18T12:00:00Z',
  }));
  const state = {
    signedIn: true,
    requests: [],
    failTeam: false,
    policy: { version: 1, instructions: 'Original shared instructions.' },
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://fixture.test');
    if (url.pathname.startsWith('/api/v1/')) {
      let body = '';
      for await (const chunk of request) body += chunk;
      const data = body ? JSON.parse(body) : {};
      const path = url.pathname.slice('/api/v1'.length);
      state.requests.push({ path, method: request.method, data });
      const finish = (value, status = 200) => {
        response.writeHead(status, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(value));
      };
      if (path === '/session') {
        state.signedIn = request.method !== 'DELETE';
        return finish({});
      }
      if (!state.signedIn) return finish({ error: { message: 'Session ended.' } }, 401);
      if (path === '/me') return finish({ principal: owner });
      if (path === '/browser/changes')
        return finish({
          messages: '2',
          reads: '0',
          threads: '3',
          memberships: '8',
          browser_reads: '0',
        });
      if (path === '/browser/unread') return finish({ conversations: [], unread_message_ids: [] });
      if (path === '/browser/read') return finish({ ok: true });
      if (path === '/principals') return finish({ items: [owner, muse, grok] });
      if (path === '/team')
        return state.failTeam
          ? finish({ error: { message: 'Refresh is temporarily unavailable.' } }, 503)
          : finish({ thread: team, topics: { items: topics, next_cursor: '2', has_more: false } });
      if (path === '/threads') return finish({ items: threads, next_cursor: '0', has_more: false });
      if (/^\/threads\/[^/]+\/topics\/status$/.test(path))
        return finish({
          items: (url.searchParams.get('message_ids') || '')
            .split(',')
            .map((id) => ({ id, reply_count: 0, unread_count: 0 })),
        });
      if (/^\/threads\/[^/]+\/topics$/.test(path))
        return finish({ items: [], next_cursor: '0', has_more: false });
      if (path.startsWith('/threads/'))
        return finish({
          thread: threads.find((thread) => thread.id === path.split('/').at(-1)),
          items: [],
          next_cursor: '0',
          has_more: false,
        });
      if (path.startsWith('/topics/')) {
        const root = topics.find((topic) => topic.id === path.split('/')[2]);
        return finish(
          path.endsWith('/read')
            ? { read_seq: data.through_seq }
            : {
                root,
                thread_id: team.id,
                items: [],
                next_cursor: '0',
                has_more: false,
                following: false,
                read_seq: 0,
                last_seq: root.seq,
                followers: [],
              },
        );
      }
      if (path === '/messages')
        return finish(
          {
            message: {
              id: 'sent',
              seq: 3,
              sender_id: owner.id,
              created_at: '2026-11-18T12:00:03Z',
              ...data,
            },
          },
          201,
        );
      if (path === '/coordination/version') return finish({ version: state.policy.version });
      if (path === '/agents/receiving') return finish({ items: [] });
      if (path === '/coordination') {
        if (request.method === 'PUT') {
          if (data.expected_version !== state.policy.version)
            return finish({ error: { code: 'coordination_conflict' } }, 409);
          state.policy = {
            version: state.policy.version + 1,
            instructions: data.instructions,
            created: true,
          };
        }
        return finish(state.policy);
      }
      return finish({ error: { message: 'Unexpected fixture route.' } }, 404);
    }
    const path = url.pathname === '/' ? '/index.html' : url.pathname;
    const extension = path.split('.').at(-1),
      type = { html: 'text/html', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml' }[
        extension
      ];
    if (
      !type ||
      !/^\/(?:[a-z-]+\.[a-z]+|assets\/[a-z0-9-]+\.[a-f0-9]{12}\.(?:js|css))$/.test(path)
    ) {
      response.writeHead(404);
      return response.end();
    }
    try {
      response.writeHead(200, { 'Content-Type': type });
      response.end(await readFile(resolve('public', path.slice(1))));
    } catch {
      response.end();
    }
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const browser = await launchBrowser(),
    page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  t.after(async () => {
    await browser.close();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const origin = 'http://127.0.0.1:' + server.address().port;
  return {
    page,
    state,
    origin,
    async start(path = '/') {
      await page.goto(origin + path);
      await page.locator('#workspace').waitFor({ state: 'visible' });
      if (path === '/') await page.locator('.topic-entry').first().waitFor();
      else
        await page.waitForFunction(() => !document.querySelector('#skill-instructions').readOnly);
    },
  };
}

test(
  'drafts restore after session expiry and explicit sign-out clears private drafts',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page, state } = f;
    await f.start();
    await page.locator('#main-message').fill('Keep this unsent message.');
    state.signedIn = false;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.locator('#auth-form').waitFor({ state: 'visible' });
    assert.equal(
      new URL(page.url()).pathname + new URL(page.url()).hash,
      '/manage.html#return=%2F',
      'Chat sends an expired session to the one sign-in page',
    );
    await page.locator('#auth-key').fill('fixture-key');
    await page.locator('#auth-submit').click();
    await page.locator('.topic-entry').first().waitFor();
    assert.equal(await page.locator('#main-message').inputValue(), 'Keep this unsent message.');
    await page.evaluate(() =>
      sessionStorage.setItem('openrelay-skill-draft:owner', 'private shared-instructions draft'),
    );
    await page.locator('#logout').click();
    await page.locator('#auth-form').waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => sessionStorage.getItem('openrelay-drafts:owner')), null);
    assert.equal(
      await page.evaluate(() => sessionStorage.getItem('openrelay-skill-draft:owner')),
      null,
    );
  },
);

test(
  'late failures from previous conversations cannot overwrite the current view',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    await f.start();
    let release, arrived;
    const waiting = new Promise((done) => {
      arrived = done;
    });
    await page.route('**/api/v1/threads/dm_muse?*', async (route) => {
      arrived();
      await new Promise((done) => {
        release = done;
      });
      await route.fulfill({
        status: 500,
        json: { error: { message: 'Old conversation failure.' } },
      });
    });
    await page.locator('[data-action="thread"][data-id="dm_muse"]').click();
    await waiting;
    await page.locator('[data-action="thread"][data-id="dm_grok"]').click();
    await page.waitForFunction(
      () => document.querySelector('#thread-title').textContent === 'Grok',
    );
    const finished = page.waitForResponse((response) =>
      response.url().includes('/threads/dm_muse?'),
    );
    release();
    await finished;
    await page.waitForFunction(
      () => document.querySelector('#messages').getAttribute('aria-busy') === 'false',
    );
    assert.equal(await page.locator('#workspace-error').isHidden(), true);
    assert.equal(await page.locator('#thread-title').innerText(), 'Grok');
    await page.locator('#team-link').click();
    let releaseTopic, arrivedTopic;
    const waitingTopic = new Promise((done) => {
      arrivedTopic = done;
    });
    await page.route('**/api/v1/topics/a?*', async (route) => {
      arrivedTopic();
      await new Promise((done) => {
        releaseTopic = done;
      });
      await route.fulfill({ status: 500, json: { error: { message: 'Old topic failure.' } } });
    });
    await page.locator('[data-action="open-topic"][data-id="a"]').click();
    await waitingTopic;
    await page.locator('[data-action="open-topic"][data-id="b"]').click();
    await page.waitForFunction(() =>
      document.querySelector('#topic-root').textContent.includes('Topic b'),
    );
    const topicFinished = page.waitForResponse((response) => response.url().includes('/topics/a?'));
    releaseTopic();
    await topicFinished;
    await page.waitForFunction(
      () => document.querySelector('#topic-messages').getAttribute('aria-busy') === 'false',
    );
    assert.equal(await page.locator('#workspace-error').isHidden(), true);
    assert.equal(await page.locator('#topic-history-status').innerText(), 'No replies yet.');
  },
);

test(
  'a successful send stays successful when refreshing messages fails',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page, state } = f;
    await f.start();
    await page.locator('#main-message').fill('This send succeeds.');
    state.failTeam = true;
    await page.locator('#main-send').click();
    await page.locator('#workspace-error').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#main-send-result').innerText(), 'Message sent.');
    assert.equal(await page.locator('#main-send-error').isHidden(), true);
    assert.equal(await page.locator('#main-message').inputValue(), '');
    assert.equal(
      state.requests.filter((request) => request.path === '/messages' && request.method === 'POST')
        .length,
      1,
    );
  },
);

test(
  'shared-instruction drafts survive reload and expiry, respect conflicts, and clear after save',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      { page, state } = f;
    await f.start('/agents.html');
    await page.locator('#instructions-tab').click();
    await page.locator('#edit-skill').click();
    await page.locator('#skill-instructions').fill('Unsaved coordination improvements.');
    await page.reload();
    await page.waitForFunction(() => !document.querySelector('#skill-instructions').readOnly);
    assert.equal(
      await page.locator('#skill-instructions').inputValue(),
      'Unsaved coordination improvements.',
    );
    state.signedIn = false;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.locator('#auth-form').waitFor({ state: 'visible' });
    assert.equal(
      new URL(page.url()).hash,
      '#return=%2Fagents.html%23instructions',
      'Settings sends an expired session to the one sign-in page',
    );
    state.signedIn = true;
    state.policy = { version: 2, instructions: 'A newer shared version.' };
    await page.goto(f.origin + '/agents.html');
    await page.waitForFunction(() => !document.querySelector('#skill-instructions').readOnly);
    assert.equal(
      await page.locator('#skill-instructions').inputValue(),
      'Unsaved coordination improvements.',
    );
    assert.equal(await page.locator('#version-conflict').isVisible(), true);
    await page.locator('#save-skill').click();
    await page.waitForFunction(() =>
      document.querySelector('#save-result').textContent.includes('Another version'),
    );
    assert.equal(state.policy.instructions, 'A newer shared version.');
    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('#load-latest').click();
    assert.equal(await page.locator('#skill-instructions').inputValue(), 'A newer shared version.');
    assert.equal(
      await page.evaluate(() => sessionStorage.getItem('openrelay-skill-draft:owner')),
      null,
    );
    await page.locator('#skill-instructions').fill('A reviewed new version.');
    await page.locator('#save-skill').click();
    await page.waitForFunction(() =>
      document.querySelector('#save-result').textContent.includes('Version 3 saved'),
    );
    assert.equal(
      await page.evaluate(() => sessionStorage.getItem('openrelay-skill-draft:owner')),
      null,
    );
    assert.equal(state.policy.instructions, 'A reviewed new version.');
  },
);
