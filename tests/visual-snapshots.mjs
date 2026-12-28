// Visual regression helper, not part of `npm test`. Capture first use and a populated
// workspace with fixed timestamps at desktop and phone sizes.
//   node tests/visual-snapshots.mjs <output-directory>
//   node tests/visual-snapshots.mjs --preview <output-directory>  (keep real avatars)
//   node tests/visual-snapshots.mjs --compare <before-directory> <after-directory>
import { hash } from 'node:crypto';
import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { settleLayout } from './helpers/browser.mjs';
import { nativeBrowserFixture, trackRequests, waitForAppIdle } from './helpers/native-browser.mjs';

const viewports = {
  desktop: { viewport: { width: 1280, height: 800 } },
  phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
};
const clock = new Date('2026-06-15T15:00:00Z');

function screenshots(page, output, size) {
  // Random IDs pick different avatar tones. Keep the initials and icons visible
  // even in native dialogs, where overlay masks can fall behind the top layer.
  const style = process.argv.includes('--preview')
    ? ''
    : '.avatar:not(:has(> img)) { background-color: var(--avatar-bg) !important; color: var(--avatar-ink) !important; }';
  return async (name, ready, fullPage = false) => {
    await page.locator(ready).first().waitFor();
    await waitForAppIdle(page);
    await page.evaluate(() => document.fonts.ready);
    await settleLayout(page);
    if (
      await page
        .locator('#field-secret:visible, #invitation-packet:visible, #test-instructions:visible')
        .count()
    )
      throw new Error('Private setup fields are visible on ' + name);
    await page.screenshot({
      path: join(output, `${name}-${size}.png`),
      animations: 'disabled',
      fullPage,
      style,
    });
  };
}

async function firstConnection(t, output, size, pageOptions) {
  const { page, base, setupSecret, api } = await nativeBrowserFixture(t, {
    initialize: false,
    pageOptions,
  });
  const shot = screenshots(page, output, size);
  await page.goto(base + '/');
  await shot('setup-workspace', '#auth-name');
  await page.fill('#auth-name', 'Sam');
  await page.fill('#auth-key', setupSecret);
  await page.click('#auth-submit');
  await page.click('#modal-submit');
  await shot('setup-first-agent', '#first-agent-connect');
  await page.click('#first-agent-connect');
  await shot('setup-hosts', '[data-host="codex"]');
  await page.click('[data-host="codex"]');
  await page.fill('#agent-name', 'Echo');
  await page.uncheck('#agent-auto-wake');
  await shot('setup-configure', '#create-agent');
  await page.click('#create-agent');
  const invitation = await page.getAttribute('#open-invitation[href]', 'href');
  const code = new URLSearchParams(new URL(invitation, base).hash.slice(1)).get('agent-invite');

  // Resume from Team so the pending state has no one-time invitation on screen.
  await page.goto(base + '/');
  await page.click('#first-agent-connect');
  await shot('setup-pending', '#setup-replace');
  const token = 'agt_' + crypto.randomUUID().replaceAll('-', '');
  await api('/pairings/request', null, { code, token_hash: hash('sha256', token) });
  // Allow the same checks an owner sees to advance both dialogs automatically.
  await shot('setup-manual', '#setup-test');
  await page.click('#setup-test');
  await shot('setup-confirm', '#test-send');
  await page.click('#test-send');
  await shot('setup-delivered', '#test-copy');
  const [test] = (await api('/inbox', token)).items;
  await api('/messages/' + test.id + '/ack', token, {});
  await api('/messages', token, { type: 'text', content: 'Received.', reply_to: test.id });
  await shot('setup-replied', '#test-open[href*="replyFrom="]');
  await page.close();
}

async function compare(before, after) {
  let worst = 0;
  await mkdir(join(after, 'diff'), { recursive: true });
  for (const file of (await readdir(before)).filter((name) => name.endsWith('.png')).sort()) {
    const [a, b] = await Promise.all(
      [before, after].map((directory) =>
        sharp(join(directory, file))
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true })
          .catch(() => null),
      ),
    );
    if (!b) {
      console.log(file.padEnd(36), 'missing');
      continue;
    }
    // Full-page shots may change height; compare the shared area and report the new size.
    const width = a.info.width,
      height = Math.min(a.info.height, b.info.height);
    const resized =
      a.info.height === b.info.height ? '' : ` height ${a.info.height}->${b.info.height}`;
    if (width !== b.info.width) {
      console.log(file.padEnd(36), 'width', width, '->', b.info.width);
      worst = 100;
      continue;
    }
    // A changed pixel differs by more than antialiasing noise (red in the diff image).
    // "Beyond 2px" excludes pixels that match a neighbour within 2px, separating sub-pixel and
    // 1-2px shifts from real changes such as a missing border or a new color (magenta).
    const same = (i, j) =>
      Math.abs(a.data[i] - b.data[j]) +
        Math.abs(a.data[i + 1] - b.data[j + 1]) +
        Math.abs(a.data[i + 2] - b.data[j + 2]) <=
      24;
    const marked = Buffer.from(b.data.subarray(0, width * height * 4));
    let changed = 0,
      beyond = 0;
    for (let index = 0; index < marked.length; index += 4) {
      if (same(index, index)) continue;
      changed++;
      marked.set([255, 0, 0, 255], index);
      const x = (index / 4) % width,
        y = Math.floor(index / 4 / width);
      let near = false;
      for (let dy = -2; dy <= 2 && !near; dy++)
        for (let dx = -2; dx <= 2 && !near; dx++) {
          const nx = x + dx,
            ny = y + dy;
          if (nx >= 0 && ny >= 0 && nx < width && ny < height)
            near = same(index, (ny * width + nx) * 4);
        }
      if (!near) {
        beyond++;
        marked.set([255, 0, 255, 255], index);
      }
    }
    const percent = (changed * 400) / marked.length,
      real = (beyond * 400) / marked.length;
    worst = Math.max(worst, real);
    if (changed)
      await sharp(marked, { raw: { width, height, channels: 4 } })
        .png()
        .toFile(join(after, 'diff', file));
    console.log(
      file.padEnd(36),
      percent.toFixed(3).padStart(7) + '%',
      real.toFixed(3).padStart(7) + '% beyond 2px' + resized,
    );
  }
  console.log('worst'.padEnd(36), worst.toFixed(3) + '%');
}

async function capture(output) {
  await mkdir(output, { recursive: true });
  const cleanups = [],
    t = { after: (callback) => cleanups.unshift(callback) };
  try {
    const f = await nativeBrowserFixture(t);
    const { api, base, owner, muse, grok, codex, team, send } = f;
    await send(muse, 'Morning. I pulled the latest fixtures and the deploy checklist is green.');
    await send(grok, 'Thanks. I will review the release notes before lunch.');
    const root = await send(
      codex,
      'Should we ship the calmer chat layout this week?\nThe skeleton loading and new type scale are ready for review.',
    );
    await send(muse, 'Yes, the screenshots look right on desktop.', {
      reply_to: root.id,
    });
    await send(owner, 'Let us check the phone layout first.', {
      reply_to: root.id,
    });
    await send(grok, 'I can take the phone pass this afternoon.', {
      reply_to: root.id,
      notify: 'all',
    });
    await send(owner, 'Great. Please share a short summary when you are done.');
    await send(muse, 'Will do. `npm test` is running now.', {
      notify: 'all',
    });
    // Every DM gets a message so the sidebar order never falls back to random ids.
    await send(codex, 'The nightly build finished.', { to: [owner.principal.id] });
    await send(grok, 'I am online if you need a reviewer.', {
      to: [owner.principal.id],
    });
    const dm = await send(muse, 'A direct question: can I rotate my access key tomorrow?', {
      to: [owner.principal.id],
    });
    await send(owner, 'Yes, any time after the release.', { thread_id: dm.thread_id });
    await fetch(base + '/api/v1/messages/' + root.id + '/reactions', {
      method: 'PUT',
      headers: { Authorization: 'Bearer ' + muse.token.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ emoji: '👍' }),
    });
    const task = (
      await api('/tasks', owner.access_key, {
        title: 'Review the phone layout',
        description: 'Check Chat, Tasks and Settings at 390px wide.',
        requested_to: grok.principal.id,
      })
    ).task;
    await api('/tasks', owner.access_key, {
      title: 'Write the release summary',
      available_to_agents: true,
    });
    await api('/invites', owner.access_key, {});
    const database = f.app.database;
    for (const [index, { seq }] of database
      .prepare('SELECT seq FROM messages ORDER BY seq')
      .all()
      .entries()) {
      database
        .prepare('UPDATE messages SET created_at=? WHERE seq=?')
        .run(new Date(clock - (40 - index * 3) * 60000).toISOString(), seq);
    }
    // Fixed, distinct times keep labels and created_at orderings identical between runs.
    for (const { name } of database
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name<>'messages'")
      .all()) {
      for (const column of database.prepare(`PRAGMA table_info(${name})`).all()) {
        if (
          ![
            'created_at',
            'updated_at',
            'accepted_at',
            'acked_at',
            'read_at',
            'seen_at',
            'last_checked_at',
          ].includes(column.name) ||
          column.type !== 'TEXT'
        )
          continue;
        // Some audit tables are immutable by trigger; their times never reach the screen.
        try {
          database
            .prepare(
              `UPDATE ${name} SET ${column.name}=strftime('%Y-%m-%dT%H:%M:%fZ',?,'+'||rowid||' seconds') WHERE ${column.name} IS NOT NULL`,
            )
            .run(new Date(clock - 7200000).toISOString());
        } catch {}
      }
    }
    database
      .prepare('UPDATE invites SET expires_at=?')
      .run(new Date(clock.getTime() + 86400000).toISOString());
    // Capture only the consent screen. The displayed return port stays fixed.
    const redirect = 'http://127.0.0.1:45678/fixture-callback';
    const client = await (
      await fetch(base + '/oauth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Visual check',
          redirect_uris: [redirect],
          token_endpoint_auth_method: 'none',
        }),
      })
    ).json();
    const authorize =
      base +
      '/oauth/authorize?' +
      new URLSearchParams({
        response_type: 'code',
        client_id: client.client_id,
        redirect_uri: redirect,
        code_challenge: 'a'.repeat(43),
        code_challenge_method: 'S256',
        state: 'visual',
      });

    for (const [size, options] of Object.entries(viewports)) {
      const pageOptions = {
        ...options,
        deviceScaleFactor: 1,
        timezoneId: 'UTC',
        locale: 'en-US',
      };
      await firstConnection(t, output, size, pageOptions);
      const context = await f.browser.newContext(pageOptions);
      const page = await context.newPage();
      trackRequests(page);
      await page.clock.setFixedTime(clock);
      const shot = screenshots(page, output, size);
      const navigate = async (url) => {
        await page.goto('about:blank');
        await page.goto(base + url);
      };
      const open = async (url, ready) => {
        await navigate(url);
        await page.locator(ready).first().waitFor();
        await page.evaluate(() => scrollTo(0, 0));
        await shot(
          url
            .replace(/^\//, '')
            .replace(/[^a-z0-9]+/gi, '-')
            .replace(/-$/, '') || 'chat',
          ready,
          true,
        );
      };
      await page.goto(base + '/#access_key=' + owner.access_key);
      await page.locator('#workspace').waitFor({ state: 'visible' });
      await waitForAppIdle(page);
      const chat = async (name, hash, ready) => {
        await navigate('/' + hash);
        await shot(name, ready);
      };
      await chat('chat-team', '#thread=' + team.id, '#messages .message');
      await chat(
        'chat-thread',
        '#thread=' + team.id + '&topic=' + root.id,
        '#topic-messages .message',
      );
      await chat('chat-dm', '#thread=' + dm.thread_id, '#messages .message');
      // Agents working, from a fixed read: Muse and Grok Bot in Team and Muse in her DM, picked up
      // 42s before the fixed clock.
      const working = (agent) => ({
        principal_id: agent.principal.id,
        name: agent.principal.name,
        avatar: null,
        since: new Date(clock.getTime() - 42000).toISOString(),
        expires_at: new Date(clock.getTime() + 138000).toISOString(),
      });
      await page.route('**/api/v1/browser/working?*', (route) =>
        route.fulfill({
          json: {
            threads: [
              { thread_id: team.id, agents: [working(muse), working(grok)] },
              { thread_id: dm.thread_id, agents: [working(muse)] },
            ].sort((a, b) => a.thread_id.localeCompare(b.thread_id)),
            server_time: clock.toISOString(),
          },
        }),
      );
      await chat('chat-team-working', '#thread=' + team.id, '#main-working .working-line');
      await chat('chat-dm-working', '#thread=' + dm.thread_id, '#main-working .working-line');
      await page.unroute('**/api/v1/browser/working?*');
      await chat('tasks', '#view=tasks', '.task-row');
      await page.getByRole('button', { name: 'New task' }).click();
      await shot('task-dialog', '.task-dialog');
      await page.keyboard.press('Escape');
      await chat('task-detail', '#task=' + task.id, '.task-detail-body');
      database.prepare('DELETE FROM browser_message_reads').run();
      await chat('inbox', '#view=inbox', '.inbox-item');
      if (size === 'phone') {
        await navigate('/#thread=' + team.id);
        await page.locator('#messages .message').first().waitFor();
        await page.locator('#open-nav').click();
        await shot('chat-nav', '.sidebar');
      }
      await open('/agents.html', '.agent-card');
      await page.locator('#add-agent').click();
      await shot('settings-connect-dialog', '#connect-dialog');
      await page.keyboard.press('Escape');
      await page.locator('.agent-name-button').first().click();
      await shot('settings-agent-dialog', '#agent-dialog');
      await open('/agents.html#instructions', '#skill-preview');
      await open('/agents.html#access', '.access-keys');
      await open('/agents.html#receiving', '#agent-list .agent-name-button');
      await page.locator('#agent-list .agent-name-button').first().click();
      await page.locator('#agent-advanced summary').click();
      await shot('settings-diagnostics-detail', '#agent-advanced[open]');
      await page.locator('#agent-mailbox').click();
      await shot('settings-mailbox', '.mailbox-workspace', true);
      await page.goto(authorize);
      await shot('mcp-connect', '#consent');
      await open('/guide.html', '.help-content');
      await context.clearCookies();
      await open('/manage.html', '#auth-form');
      await context.close();
    }
  } finally {
    for (const callback of cleanups) await callback();
  }
}

if (process.argv[2] === '--compare') await compare(process.argv[3], process.argv[4]);
else
  await capture(
    (process.argv[2] === '--preview' ? process.argv[3] : process.argv[2]) ?? 'test-results/visual',
  );
