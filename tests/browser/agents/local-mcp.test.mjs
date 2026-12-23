import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeBrowserFixture } from '../../helpers/native-browser.mjs';
import { localConfig } from '../../../web/settings/agent-setup.js';

test('local MCP recipes keep credentials out of every supported host format', () => {
  const id = 'agt_example',
    args = ['mcp', '--profile', id],
    command = 'openrelay';
  const json = (host) => JSON.parse(localConfig(host, id).text);
  for (const host of ['cursor', 'gemini', 'cline', 'claude-desktop'])
    assert.deepEqual(json(host), { mcpServers: { openrelay: { command, args } } });
  assert.deepEqual(json('vscode'), { servers: { openrelay: { type: 'stdio', command, args } } });
  assert.deepEqual(json('opencode'), {
    mcp: { openrelay: { type: 'local', command: [command, ...args] } },
  });
  const run = 'openrelay mcp --profile ' + id;
  assert.equal(localConfig('stdio', id).text, run);
  assert.equal(localConfig('codex-mcp', id).text, 'codex mcp add openrelay -- ' + run);
  assert.equal(
    localConfig('claude-code-mcp', id).text,
    'claude mcp add --transport stdio openrelay -- ' + run,
  );
  assert.equal(localConfig('mcp', id), null);
  assert.equal(localConfig('codex-mcp', id + '; echo'), null);
});

test('switching local MCP apps and profiles never reuses a stale config or creates an invitation', async (t) => {
  const f = await nativeBrowserFixture(t);
  const { page, base, muse, grok } = f;
  page.setDefaultTimeout(6800);
  await f.start();
  await page.setViewportSize({ width: 320, height: 690 });
  let invites = 0;
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith('/pairings')) invites++;
  });
  await page.goto(base + '/agents.html#agent=' + muse.principal.id);
  await page.click('#agent-advanced summary');
  await page.click('#agent-local-mcp');
  await page.waitForSelector('#local-config');
  assert.equal(
    await page.inputValue('#local-config'),
    'openrelay mcp --profile ' + muse.principal.id,
  );
  for (const host of [
    'cursor',
    'vscode',
    'gemini',
    'opencode',
    'cline',
    'claude-desktop',
    'claude-code-mcp',
    'codex-mcp',
  ]) {
    await page.selectOption('#setup-host', host);
    assert.equal(await page.inputValue('#local-config'), localConfig(host, muse.principal.id).text);
    const setup = await page.inputValue('#setup-instructions');
    assert.ok(setup.includes('configured local openrelay MCP server'));
    assert.ok(setup.includes(muse.principal.id));
    assert.match(await page.innerText('#local-guide'), /get_context/);
    assert.doesNotMatch(setup, /join --invite|#agent-invite=|call start/);
    assert.ok(
      await page.locator('#connect-dialog').evaluate((el) => el.scrollWidth <= el.clientWidth),
    );
    assert.equal(await page.isVisible('#mcp-url'), false);
    assert.equal(await page.isVisible('#new-agent-form'), false);
  }
  await page.selectOption('#setup-agent', grok.principal.id);
  assert.equal(
    await page.inputValue('#local-config'),
    localConfig('codex-mcp', grok.principal.id).text,
  );
  const next = await page.inputValue('#setup-instructions');
  assert.ok(next.includes(grok.principal.id) && !next.includes(muse.principal.id));
  await page.selectOption('#setup-host', 'mcp');
  assert.equal(await page.isVisible('#local-mcp'), false);
  assert.equal(await page.inputValue('#local-config'), '');
  assert.equal(await page.inputValue('#mcp-url'), base + '/mcp');
  assert.equal(invites, 0);
});

test('new local MCP invitation separates the executable config from the private join link', async (t) => {
  const f = await nativeBrowserFixture(t);
  const { page, base } = f;
  page.setDefaultTimeout(7500);
  await f.start();
  await page.goto(base + '/agents.html#connect-agent');
  await page.selectOption('#setup-host', 'cursor');
  await page.waitForSelector('#agent-name');
  assert.equal(await page.isVisible('#local-config'), false);
  await page.fill('#agent-name', 'Desk');
  await page.click('#create-agent');
  await page.waitForSelector('#invitation');
  assert.equal(await page.isVisible('#local-config'), false);
  assert.equal(await page.isVisible('#copy-setup'), false);
  await page.click('#local-heading');
  await page.waitForSelector('#local-config');
  const packet = await page.inputValue('#invitation-packet');
  assert.match(packet, /#agent-invite=/);
  await page.waitForFunction(() => document.querySelector('#setup-agent').value !== '');
  const id = await page.inputValue('#setup-agent');
  const config = await page.inputValue('#local-config');
  assert.equal(config, localConfig('cursor', id).text);
  assert.ok(packet.includes(config));
  assert.ok(packet.includes('~/.cursor/mcp.json'));
  assert.ok(!config.includes('#agent-invite'));
  await page.evaluate(() =>
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (value) => (window.copied = value) },
    }),
  );
  await page.click('#copy-local');
  await page.waitForFunction(
    () => document.querySelector('#local-result').textContent === 'Copied',
  );
  assert.equal(await page.evaluate(() => window.copied), config);
  await page.selectOption('#setup-host', 'vscode');
  assert.equal(await page.innerText('#local-result'), '');
  const updated = await page.inputValue('#invitation-packet');
  assert.ok(updated.includes(packet.match(/#agent-invite=agp_[\w-]+/)[0]));
  assert.ok(updated.includes(localConfig('vscode', id).text));
  assert.ok(!updated.includes('~/.cursor'));
  assert.equal(await page.isVisible('#local-config'), false);
  assert.equal(await page.inputValue('#local-config'), localConfig('vscode', id).text);
});
