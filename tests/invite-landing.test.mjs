import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { invitationHandoff, inviteCommand } from '../public/agent-handoff.js';

test('only a local single-use invitation can become a setup command', () => {
  const origin = 'https://relay.example';
  const handoff = (url) => invitationHandoff(url, { host: 'codex', id: 'agt_example' }, origin);
  for (const url of [
    'https://elsewhere.example/#agent-invite=agp_example',
    'https://user@relay.example/#agent-invite=agp_example',
    origin + '/?x=1#agent-invite=agp_example',
    origin + '/#agent-invite=agp_example&other=1',
    origin + "/#agent-invite=agp_example'abc",
    origin + '/#agent-invite=agp_example%0a',
  ])
    assert.throws(() => handoff(url), /unexpected invitation/);
});

// The recipient landing page is public content: it explains the bounded join, never asks for
// the owner's key, and never claims or approves an invitation by itself.
test('the invitation landing explains the bounded join without asking for owner credentials', async () => {
  const html = await readFile('public/manage.html', 'utf8');
  const section = html.slice(html.indexOf('id="agent-invite"'), html.indexOf('id="invite-back"'));
  assert.ok(section.length > 200, 'a dedicated recipient section exists');
  for (const marker of [
    'invite-steps-list',
    'invite-command',
    'copy-invite-command',
    'invite-error',
  ])
    assert.ok(section.includes(marker), marker);
  assert.ok(!section.includes('type="password"'), 'the recipient path has no credential field');
  assert.ok(
    !section.includes('auth-key'),
    'the owner sign-in form stays outside the recipient section',
  );
  // Static, fetchable text remains available through the compatibility landing page.
  assert.ok(html.includes('id="public-agent-note"'));
  assert.match(html, /#agent-invite=/);
  assert.match(
    html,
    /join --invite 'URL' --manual/,
    'the static fallback must not silently enable legacy automatic receiving',
  );
  assert.match(html, /href="\/agent-guide\.md"/, 'the invitation page links the agent guide');
});

test('the app resolves invitation links publicly, keeps the code out of history and never claims one', async () => {
  const app = await readFile('public/app.js', 'utf8');
  assert.match(app, /history\.replaceState\(null, '', location\.pathname \+ location\.search\)/);
  assert.match(app, /\/pairings\/resolve/);
  assert.match(app, /inviteCommand\(location.origin, code, host\)/);
  assert.equal(
    inviteCommand('https://relay.example', 'abc', 'bad $HOME'),
    inviteCommand('https://relay.example', 'abc'),
  );
  assert.match(
    inviteCommand('https://relay.example', 'abc', 'hermes'),
    /OPENRELAY_SKILL_HOST=hermes /,
  );
  const command = inviteCommand('https://relay.example', "agp_it's private");
  assert.ok(
    command.endsWith(
      "openrelay join --invite 'https://relay.example/#agent-invite=agp_it%27s%20private' --manual",
    ),
  );
  assert.doesNotMatch(app, /--no-wait/);
  assert.match(app, /params\.get\('agent-invite'\)/);
  const boot = app.slice(
    app.indexOf('async function boot()'),
    app.indexOf('function renderInviteStatic'),
  );
  assert.ok(
    boot.indexOf('history.replaceState') < boot.indexOf("api('/session'"),
    'fragment secrets leave history before session exchange',
  );
  assert.match(
    boot,
    /if \(agentInvite\) \{\s*await showAgentInvitation\(agentInvite, [^;]+;\s*return;/,
  );
  const view = app.slice(
    app.indexOf('async function showAgentInvitation'),
    app.indexOf("$('#invite-back')"),
  );
  assert.ok(!view.includes('/session'), 'opening a link never signs anyone in');
  assert.ok(!/approve|reject/.test(view), 'opening a link never resolves an invitation');
  assert.match(
    view,
    /status === 410/,
    'a used, expired or revoked link is explained instead of retried',
  );
});

test('Settings and Access have no delegation, sign-in link or approval controls', async () => {
  const [app, settings, html, manage] = await Promise.all([
    readFile('public/app.js', 'utf8'),
    readFile('public/agents.js', 'utf8'),
    readFile('public/agents.html', 'utf8'),
    readFile('public/manage.html', 'utf8'),
  ]);
  for (const source of [app, settings, html, manage])
    assert.doesNotMatch(
      source,
      /can_invite_agents|can_help_owner_login|owner-login|pairing-requests|verification_code/,
    );
});
