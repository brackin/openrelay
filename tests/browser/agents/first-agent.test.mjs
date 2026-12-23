import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture, waitForAppIdle } from '../../helpers/native-browser.mjs';
import { connectionPath } from '../../../web/settings/agent-setup.js';

async function workspace(t) {
  const f = await nativeBrowserFixture(t, { initialize: false });
  const { page, base, setupSecret } = f;
  page.setDefaultTimeout(9500);
  await page.goto(base + '/');
  await page.fill('#auth-name', 'Owner');
  await page.fill('#auth-key', setupSecret);
  await page.click('#auth-submit');
  const key = await page.inputValue('#field-secret');
  await page.click('#modal-submit');
  await page.waitForSelector('#first-agent-connect');
  return { ...f, key };
}

const title = (page, text) =>
  page.waitForFunction(
    (expected) => document.querySelector('#test-title').textContent === expected,
    text,
  );

test('location guidance allows remote HTTPS and catches loopback even over HTTPS', () => {
  for (const url of [
    'https://127.0.0.2',
    'https://localhost',
    'https://[::1]',
    'http://relay.example',
  ]) {
    for (const host of ['chatgpt', 'claude', 'hosted', 'remote-cli'])
      assert.equal(connectionPath(host, new URL(url)).path, 'blocked');
  }
  const url = new URL('https://relay.example');
  assert.equal(connectionPath('hosted', url).path, 'mcp');
  assert.equal(connectionPath('remote-cli', url).path, 'cli');
});

test('the Team prompt survives a solo post, dismisses locally, and the empty DM action still connects', async (t) => {
  const { page, base, key, api } = await workspace(t);
  assert.equal(await page.isVisible('#message-empty'), false);
  await page.fill('#main-message', 'My first message');
  await page.press('#main-message', 'Enter');
  await page.waitForFunction(
    () => document.querySelector('#main-send-result').textContent === 'Message sent.',
  );
  await page.reload();
  await page.locator('#messages').getByText('My first message', { exact: true }).first().waitFor();
  await page.click('#first-agent-dismiss');
  await page.reload();
  await waitForAppIdle(page);
  assert.equal(await page.isVisible('#first-agent'), false);
  await page.click('#new-dm');
  await page.waitForSelector('#setup-host');
  assert.equal(await page.isVisible('#mcp-url'), false);
  await page.setViewportSize({ width: 360, height: 760 });
  for (const host of ['unsure', 'chatgpt', 'claude', 'remote-cli']) {
    await page.selectOption('#setup-host', host);
    assert.equal(await page.isVisible('#mcp-url'), false);
    assert.equal(await page.isVisible('#new-agent-form'), false);
    assert.equal(await page.isVisible('#setup-hosting'), host !== 'unsure');
    assert.match(
      await page.innerText('#setup-guidance'),
      host === 'unsure' ? /local terminal/ : /HTTPS/,
    );
  }
  await page.selectOption('#setup-host', 'mcp');
  assert.equal(await page.inputValue('#mcp-url'), base + '/mcp');
  assert.equal(await page.isVisible('#setup-approval'), true);
  assert.equal(await page.isVisible('#setup-test'), false);
  for (const host of ['claude-code', 'codex', 'hermes', 'terminal']) {
    await page.selectOption('#setup-host', host);
    assert.equal(await page.isVisible('#agent-name'), true);
    assert.equal(await page.isVisible('#mcp-url'), false);
    assert.ok(
      await page.locator('#connect-dialog').evaluate((el) => el.scrollWidth <= el.clientWidth),
    );
  }
  assert.equal((await api('/agents/receiving', key)).items.length, 0);
});

async function acceptInvite(api, code) {
  const token = 'agt_' + crypto.randomUUID().replaceAll('-', '');
  const token_hash = Buffer.from(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)),
  ).toString('hex');
  const { pairing } = await api('/pairings/request', null, { code, token_hash });
  assert.equal(pairing.status, 'approved');
  return token;
}

test('new invitations suggest the right icon until the owner chooses one', async (t) => {
  const { page, key, api } = await workspace(t);
  await page.click('#first-agent-connect');
  await page.click('[data-host="hermes"]');
  const picker = page.locator('#new-agent-icons');
  const current = picker.locator('[aria-pressed="true"]');
  for (const [name, icon] of [
    ['Dot', 'dots'],
    ['muse', 'muse'],
    [' Grok Bot ', 'grok'],
  ]) {
    await page.fill('#agent-name', name);
    assert.equal(await current.locator('img').getAttribute('src'), '/avatars/' + icon + '.svg');
  }
  await page.fill('#agent-name', 'Dotty');
  assert.equal(await current.getAttribute('aria-label'), 'Initials icon');
  await picker.getByRole('button', { name: 'Initials icon' }).click();
  await page.fill('#agent-name', 'Muse');
  assert.equal(await current.getAttribute('aria-label'), 'Initials icon');
  await picker.getByRole('button', { name: 'Dot icon' }).click();
  await page.fill('#agent-name', 'Grok');
  assert.equal(await current.getAttribute('aria-label'), 'Dot icon');
  await page.click('#create-agent');
  await page.waitForSelector('#invitation');
  assert.equal((await api('/agents/receiving', key)).items[0].avatar, 'preset:dots');
  await page.click('#connect-close');
  await page.click('#add-agent');
  await page.click('[data-host="codex"]');
  await page.fill('#agent-name', 'Muse');
  assert.equal(await current.getAttribute('aria-label'), 'Muse icon');
});

test('one prompt fits on a phone, survives host changes and keeps a late copy out of a new view', async (t) => {
  const { page, api, key } = await workspace(t);
  await page.setViewportSize({ width: 375, height: 750 });
  await page.click('#first-agent-connect');
  await page.selectOption('#setup-host', 'cursor');
  await page.fill('#agent-name', 'Mira');
  await page.click('#create-agent');
  await page.waitForSelector('#invitation');
  await page.waitForFunction(() => document.querySelector('#setup-agent').value !== '');
  const prompt = await page.inputValue('#invitation-packet');
  assert.ok(
    await page
      .locator('#connect-dialog')
      .evaluate((el) => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth),
  );
  await page.evaluate(() =>
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: (text) =>
          new Promise((resolve) => {
            window.finishCopy = resolve;
            window.copied = text;
          }),
      },
    }),
  );
  await page.click('#copy-invitation');
  assert.ok(
    await page.evaluate(() => window.copied === document.querySelector('#invitation-packet').value),
  );
  await page.selectOption('#setup-host', 'mcp');
  await page.evaluate(() => window.finishCopy());
  assert.equal(await page.inputValue('#invitation-packet'), '');
  assert.equal(await page.isVisible('#copy-invitation'), false);
  assert.equal(await page.textContent('#invitation-feedback'), '');
  await page.selectOption('#setup-host', 'cursor');
  assert.ok((await page.inputValue('#invitation-packet')) === prompt);
  await page.evaluate(() => {
    navigator.clipboard.writeText = async () => {
      throw Error('blocked');
    };
  });
  await page.click('#copy-invitation');
  await page.waitForSelector('#invitation-packet:focus');
  assert.ok(
    await page
      .locator('#invitation-packet')
      .evaluate((el) => el.selectionEnd === el.value.length && el.selectionStart === 0),
  );
  assert.equal((await api('/agents/receiving', key)).items.length, 1);
});

test('owner resumes the same invitation and sees a verified first reply only after an exact response', async (t) => {
  const { page, base, key, api } = await workspace(t);
  await page.click('#first-agent-connect');
  await page.selectOption('#setup-host', 'codex');
  await page.fill('#agent-name', 'Echo');
  await page.click('#create-agent');
  await page.waitForSelector('#invitation');
  const packet = await page.inputValue('#invitation-packet');
  assert.ok(/npm install .*\/openrelay-cli\.tgz/.test(packet));
  assert.ok(!packet.includes('INVITATION_URL'));
  assert.ok(packet.includes('openrelay skill --profile agt_'));
  assert.ok(packet.includes('agent_instructions'));
  for (const field of ['#setup-agent', '#copy-setup', '#setup-mode', '#setup-preview'])
    assert.equal(await page.isVisible(field), false);
  assert.ok(packet.includes('OPENRELAY_SKILL_HOST=codex '));
  await page.selectOption('#setup-host', 'hermes');
  const updated = await page.inputValue('#invitation-packet');
  assert.ok(updated.includes('OPENRELAY_SKILL_HOST=hermes '));
  assert.ok(!updated.includes('OPENRELAY_SKILL_HOST=codex '));
  const landing = await page.context().browser().newPage();
  const invitationUrl = await page.getAttribute('#open-invitation', 'href');
  const writes = [];
  landing.on('request', (request) => {
    if (request.method() !== 'GET') writes.push(new URL(request.url()).pathname);
  });
  await landing.goto(invitationUrl);
  await landing.locator('#invite-summary').filter({ hasText: 'open until' }).waitFor();
  assert.equal(new URL(landing.url()).hash, '');
  assert.deepEqual(writes, ['/api/v1/pairings/resolve']);
  assert.equal(await landing.locator('input[type=password]:visible').count(), 0);
  await landing.waitForSelector('#copy-invite-command');
  assert.equal(await landing.locator('#invite-steps-list li').count(), 3);
  assert.ok(
    (await landing.textContent('#invite-command')).includes('OPENRELAY_SKILL_HOST=hermes '),
  );
  assert.match(packet, /openrelay me --compact --profile agt_/);
  assert.match(packet, /openrelay coordination --profile agt_/);
  assert.equal(packet.match(/#agent-invite=/g).length, 1);
  assert.doesNotMatch(packet, /openrelay start|openrelay inbox/);
  const code = packet.match(/#agent-invite=(agp_[\w-]+)/)[1];
  await page.goto(base + '/');
  await page.waitForSelector('#first-agent');
  assert.match(await page.innerText('#first-agent-title'), /Finish connecting/);
  await page.click('#first-agent-connect');
  await page.waitForSelector('#setup-replace');
  assert.match(await page.innerText('#setup-mode'), /previous link/);
  assert.equal(await page.isVisible('#setup-test'), false);
  const token = await acceptInvite(api, code);
  await landing.goto(invitationUrl);
  await landing.locator('#invite-error').waitFor();
  assert.match(await landing.innerText('#invite-error'), /already used/);
  assert.equal(await landing.isVisible('#invite-steps'), false);
  await landing.close();
  const { items } = await api('/agents/receiving', key);
  assert.equal(items.length, 1);
  assert.equal(await page.inputValue('#setup-agent'), items[0].id);
  assert.doesNotMatch((await api('/coordination', token)).instructions, /Grok Bot|Muse/);
  await page.click('#setup-refresh');
  await page.waitForSelector('#setup-test');
  assert.equal(
    await page.getAttribute('#connect-dialog .setup-track [aria-current]', 'data-step'),
    '3',
  );
  assert.match(await page.innerText('#setup-mode'), /Manual/);
  const resume = await page.inputValue('#setup-instructions');
  assert.ok(resume.includes('openrelay me --compact --profile ' + items[0].id));
  assert.doesNotMatch(resume, /#agent-invite=|join --invite/);
  assert.ok(!resume.includes(code));
  await page.click('#setup-test');
  await title(page, 'Send a test DM to Echo?');
  assert.match(await page.innerText('#test-status'), /may charge/);
  assert.equal((await api('/agents/receiving', key)).items[0].pending_count, 0);
  await page.click('#test-send');
  await title(page, 'Delivered to inbox');
  assert.match(await page.innerText('#test-status'), /paste the test prompt/);
  const link = new URL(await page.getAttribute('#test-open', 'href'), base);
  const id = new URLSearchParams(link.hash.slice(1)).get('message');
  await page.evaluate(() =>
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (text) => {
          window.copiedTest = text;
        },
      },
    }),
  );
  assert.ok(await page.locator('#test-copy').evaluate((el) => el.classList.contains('primary')));
  assert.ok(await page.locator('#test-send').evaluate((el) => !el.classList.contains('primary')));
  await page.click('#test-copy');
  const check = await page.evaluate(() => window.copiedTest);
  assert.ok(check.includes('topic-catch-up ' + id + ' --after 0 --limit 1'));
  assert.ok(check.includes('reply_to "' + id + '"'));
  assert.ok(check.includes('openrelay ack ' + id + ' --profile ' + items[0].id));
  assert.ok(!check.includes(token) && !check.includes(code) && !check.includes(key));
  assert.equal((await api('/messages/' + id + '/receipts', key)).recipients[0].read_at, null);
  await api('/inbox', token);
  await page.click('#test-refresh');
  await title(page, 'Message retrieved');
  assert.equal(await page.isVisible('#test-copy'), false);
  await api('/messages/' + id + '/ack', token, {});
  await page.click('#test-refresh');
  await title(page, 'Acknowledged');
  await page.goto(base + '/');
  await page.waitForSelector('#first-agent');
  assert.equal(await page.innerText('#first-agent-title'), 'Test your first agent');
  await page.click('#first-agent-connect');
  await page.click('#setup-test');
  await title(page, 'Acknowledged');
  const { message } = await api('/messages', token, {
    type: 'text',
    content: 'Hello from Echo',
    reply_to: id,
  });
  await title(page, 'Reply received');
  assert.equal(await page.inputValue('#test-instructions'), '');
  await page.waitForFunction(() => document.querySelector('#agent-waiting').textContent === '0');
  assert.equal(await page.innerText('#test-open'), 'Open reply');
  assert.equal(await page.isVisible('#test-customize'), true);
  await page.click('#test-open');
  await page.waitForFunction(
    (id) => document.activeElement?.getAttribute('data-message') === id,
    message.id,
  );
  await page.locator('#messages').getByText('Hello from Echo', { exact: true }).first().waitFor();
  await page.goto(base + '/');
  await page.locator(`#dm-person option[value="${items[0].id}"]`).waitFor({ state: 'attached' });
  assert.equal(await page.isVisible('#first-agent'), false);
  await page.click('#new-dm');
  assert.equal(await page.isVisible('#new-dm-form'), true);
});

test('a new invitation for a connected identity is kept until explicitly cleared', async (t) => {
  const f = await nativeBrowserFixture(t);
  const { page, base, muse } = f;
  await f.start();
  assert.equal(await page.isVisible('#first-agent'), false);
  await page.goto(base + '/agents.html#agent=' + muse.principal.id);
  await page.click('#agent-advanced summary');
  await page.click('#agent-detail-invite');
  await page.waitForSelector('#invitation');
  await waitForAppIdle(page);
  assert.ok((await page.inputValue('#invitation-packet')).includes('#agent-invite='));
  await page.click('#connect-close');
  await page.waitForFunction(() => !document.querySelector('#invitation-packet').value);
});

test('automatic and stalled notifications give different guidance and never count as a reply', async (t) => {
  const { page, base, key, api } = await workspace(t);
  const { principal } = await api('/agents', key, { name: 'Piper' });
  let failed = false;
  await page.route('**/api/v1/agents/receiving', async (route) => {
    const response = await route.fetch();
    const value = await response.json();
    value.items[0].native_wake = {
      supported: true,
      configured: true,
      pending_count: 1,
      state: failed ? 'failed' : 'accepted',
    };
    await route.fulfill({ response, json: value });
  });
  await page.goto(base + '/agents.html#first-agent');
  await page.waitForSelector('#setup-test');
  assert.equal(await page.inputValue('#setup-agent'), principal.id);
  assert.match(await page.innerText('#setup-mode'), /host must be running/);
  await page.click('#setup-test');
  await page.click('#test-send');
  await title(page, 'Delivered to inbox');
  assert.match(await page.innerText('#test-status'), /Automatic notifications/);
  assert.equal(await page.isVisible('#test-copy'), false);
  failed = true;
  await page.reload();
  await page.locator('[data-agent-id="' + principal.id + '"]').click();
  await page.click('#agent-test');
  await title(page, 'Delivered to inbox');
  assert.match(await page.innerText('#test-status'), /failed or stalled/);
  assert.equal(await page.isVisible('#test-copy'), true);
  assert.equal((await api('/agents/receiving', key)).items[0].pending_count, 1);
});

test('a lost invitation response recovers the exact identity across reload and another join', async (t) => {
  const { page, api, key } = await workspace(t);
  await page.click('#first-agent-connect');
  await page.click('[data-host="hermes"]');
  await page.fill('#agent-name', 'Zephyr');
  await page.click('#new-agent-icons [aria-label="Dot icon"]');
  const lost = page.waitForEvent('requestfailed', (request) =>
    request.url().endsWith('/api/v1/pairings'),
  );
  await page.route(
    '**/api/v1/pairings',
    async (route) => {
      // Commit the actual request, then simulate losing the response in transit.
      await api('/pairings', key, route.request().postDataJSON());
      await api('/agents', key, { name: 'Alpha' });
      await route.abort();
    },
    { times: 1 },
  );
  await page.click('#create-agent');
  await lost;
  await page.waitForSelector('#setup-replace');
  const { items } = await api('/agents/receiving', key);
  const agent = items.find((item) => item.name === 'Zephyr');
  assert.equal(agent.avatar, 'preset:dots');
  assert.equal(items.length, 2);
  assert.equal(await page.inputValue('#setup-agent'), agent.id);
  await page.reload();
  await page.waitForSelector('#setup-replace');
  assert.equal(await page.inputValue('#setup-agent'), agent.id);
  await page.click('#setup-replace');
  await page.waitForSelector('#invitation');
  const link = await page.getAttribute('#open-invitation', 'href');
  assert.ok(link.includes('#agent-invite='));
  assert.equal(await page.evaluate(() => JSON.stringify(sessionStorage).includes('agp_')), false);
  assert.equal((await api('/agents/receiving', key)).items.length, 2);
  await page.route('**/api/v1/pairings/status/*', (route) => route.abort(), { times: 1 });
  const token = await acceptInvite(api, link.split('#agent-invite=')[1]);
  await page.waitForSelector('#setup-test');
  assert.equal(await page.inputValue('#setup-agent'), agent.id);
  assert.equal(await page.inputValue('#invitation-packet'), '');
  assert.equal(await page.getAttribute('#open-invitation', 'href'), null);
  await page.click('#setup-test');
  await title(page, 'Send a test DM to Zephyr?');
  await page.route('**/api/v1/messages/*/receipts', (route) => route.abort(), { times: 1 });
  await page.click('#test-send');
  await title(page, 'Status unavailable');
  await title(page, 'Delivered to inbox');
  const linkToTest = new URL(await page.getAttribute('#test-open', 'href'), page.url());
  const reply_to = new URLSearchParams(linkToTest.hash.slice(1)).get('message');
  await api('/messages', token, { type: 'text', content: 'Here', reply_to });
  await page.click('#test-refresh');
  await title(page, 'Reply received');
  await page.click('#test-another');
  await page.waitForSelector('#host-picker');
  assert.equal(await page.inputValue('#setup-agent'), '');
  assert.equal(await page.inputValue('#agent-name'), '');
});

test('multiple simultaneous MCP joins require choosing the intended agent', async (t) => {
  const { page, api, key } = await workspace(t);
  await page.click('#first-agent-connect');
  await page.click('[data-host="mcp"]');
  await api('/agents', key, { name: 'East' });
  const west = await api('/agents', key, { name: 'West' });
  await page.click('#setup-refresh');
  await page.waitForFunction(() => document.querySelectorAll('#setup-agent option').length === 3);
  assert.equal(await page.inputValue('#setup-agent'), '');
  assert.equal(await page.isVisible('#setup-test'), false);
  assert.match(await page.inputValue('#setup-instructions'), /Confirm me.id and me.name/);
  await page.selectOption('#setup-agent', west.principal.id);
  const setup = await page.inputValue('#setup-instructions');
  assert.ok(setup.includes('me.id differs from ' + west.principal.id));
  assert.match(setup, /get_context without known_version/);
  assert.doesNotMatch(setup, /join --invite|openrelay start|openrelay inbox/);
  await page.click('#setup-test');
  await title(page, 'Send a test DM to West?');
});

for (const version of ['older', 'previous']) {
  test(
    version + ' stock instructions can be previewed as neutral defaults without publishing',
    async (t) => {
      const { page, base, key, api } = await workspace(t);
      const current = await api('/coordination', key);
      const legacy = {
        ...current,
        sha256: '25890dadad03cbca0220bc3d57ed53e12827131816636583b0bb983d7c068c80',
        instructions: current.instructions
          .replace(/## Discussion\n[\s\S]*?## Focused questions/, '## Focused questions')
          .replace(
            'Share only the authorized information needed by the people and agents in this conversation.',
            'Share only the relevant authorized context across personal and work boundaries.',
          ),
      };
      const previous = {
        ...current,
        sha256: 'f1393750da41aac72272703142271ecb5379c5665db634f10c85cd34a3422247',
        instructions: current.instructions.replace(
          /Answer the specific message with CLI reply[^\n]*\n\n/,
          '',
        ),
      };
      const seed = version === 'older' ? legacy : previous;
      await page.route('**/api/v1/coordination', (route) => route.fulfill({ json: seed }));
      await page.goto(base + '/agents.html#instructions');
      await page.click('#review-defaults');
      assert.equal(await page.inputValue('#skill-instructions'), current.instructions);

      assert.equal((await api('/coordination', key)).version, 1);
    },
  );
}

test('a workspace with its own instructions is never offered a stock replacement', async (t) => {
  const { page, base, key, api } = await workspace(t);
  const current = await api('/coordination', key);
  await page.route('**/api/v1/coordination', (route) =>
    route.fulfill({
      json: {
        ...current,
        version: 2,
        sha256: '25890dadad03cbca0220bc3d57ed53e12827131816636583b0bb983d7c068c80',
      },
    }),
  );
  await page.goto(base + '/agents.html#instructions');
  await page.locator('#edit-skill').waitFor();
  assert.equal(await page.isVisible('#review-defaults'), false);
});
