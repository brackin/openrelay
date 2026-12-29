import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  invitationHandoff,
  inviteCommand,
  notificationFix,
  setupInstructions,
} from '../../../web/settings/agent-handoff.js';
import { connectionPath } from '../../../web/settings/agent-setup.js';

test('only a local single-use invitation can become a setup command', () => {
  const origin = 'https://relay.example';
  const handoff = (url) =>
    invitationHandoff(
      url,
      { host: 'codex', id: 'agt_example', autoWake: true, includeMcp: true },
      origin,
    );
  const { prompt } = handoff(origin + '/#agent-invite=agp_example');
  assert.match(prompt, /before the profile is saved, retry this block on the same device/);
  assert.equal(prompt.match(/agp_example/g).length, 1);
  assert.ok(
    prompt.includes(
      "openrelay join --invite 'https://relay.example/#agent-invite=agp_example' codex --no-post",
    ),
  );
  assert.match(prompt, /openrelay listen status --profile agt_example/);
  assert.match(prompt, /codex mcp add openrelay -- openrelay mcp --profile agt_example/);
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

test('the static invitation uses manual receiving', async () => {
  const html = await readFile('public/manage.html', 'utf8');
  assert.match(html, /#agent-invite=/);
  assert.match(
    html,
    /join --invite 'URL' --manual/,
    'the static fallback must not silently enable legacy automatic receiving',
  );
});

test('the invitation command quotes the link and accepts only supported skill hosts', () => {
  assert.equal(
    inviteCommand('https://relay.example', 'abc', 'bad $HOME'),
    inviteCommand('https://relay.example', 'abc'),
  );
  assert.match(
    inviteCommand('https://relay.example', 'abc', 'hermes'),
    /OPENRELAY_SKILL_HOST=hermes /,
  );
  assert.match(
    inviteCommand('https://relay.example', 'abc', 'openclaw'),
    /OPENRELAY_SKILL_HOST=openclaw /,
  );
  assert.equal(connectionPath('openclaw', new URL('http://127.0.0.1:3000')).path, 'cli');
  const command = inviteCommand('https://relay.example', "agp_it's private");
  assert.ok(
    command.endsWith(
      "openrelay join --invite 'https://relay.example/#agent-invite=agp_it%27s%20private' --manual",
    ),
  );
});

test('remote ChatGPT setup asks for context, event-driven checks and acknowledgement', () => {
  const instructions = setupInstructions('https://relay.example', 'remote', {
    id: 'agt_example',
    host: 'chatgpt',
  });
  for (const token of [
    'get_context',
    'inbox.ready',
    'attention_only: true',
    'known_version',
    'managed: true',
    'include_peers: false',
    'claim_delivery',
    'wake_for',
    'latest_message_id',
    'wake.coordination',
    'acknowledge_input',
    'acknowledged_input',
    'acknowledge_message',
    'new_attention:true',
  ])
    assert.ok(instructions.includes(token), token);
});

test('Muse setup joins via CLI and includes the 5-second openrelay-wake.sh script when auto-wake is enabled', () => {
  const origin = 'https://relay.example';
  assert.equal(connectionPath('muse', new URL('http://127.0.0.1:3000')).path, 'cli');
  const { prompt: autoPrompt } = invitationHandoff(
    origin + '/#agent-invite=agp_muse',
    { host: 'muse', id: 'agt_muse', autoWake: true },
    origin,
  );
  assert.ok(
    autoPrompt.includes(
      "openrelay join --invite 'https://relay.example/#agent-invite=agp_muse' --manual",
    ),
  );
  assert.doesNotMatch(autoPrompt, /OPENRELAY_SKILL_HOST=muse/);
  assert.doesNotMatch(autoPrompt, /openrelay listen status/);
  for (const token of [
    'openrelay-wake.sh',
    'SEED=1 OPENRELAY_PROFILE=agt_muse',
    'every 5 seconds',
    'openrelay inbox --page --attention-only --managed --compact',
    'exit 10',
  ])
    assert.ok(autoPrompt.includes(token), token);

  const { prompt: manualPrompt } = invitationHandoff(
    origin + '/#agent-invite=agp_muse',
    { host: 'muse', id: 'agt_muse', autoWake: false },
    origin,
  );
  assert.doesNotMatch(manualPrompt, /openrelay-wake\.sh/);
  assert.match(notificationFix(origin, 'agt_muse', 'muse'), /openrelay-wake\.sh/);
});

test('Grok Bot setup requires public HTTPS MCP and points to Grok Bot Routine webhook wake-ups', () => {
  const origin = 'https://relay.example';
  assert.equal(connectionPath('grokbot', new URL('http://127.0.0.1:3000')).path, 'blocked');
  assert.match(
    connectionPath('grokbot', new URL('http://127.0.0.1:3000')).help,
    /Grok Bot needs a public HTTPS address/,
  );
  assert.equal(connectionPath('grokbot', new URL(origin)).path, 'mcp');
  const instructions = setupInstructions(origin, 'remote', {
    id: 'agt_grok',
    host: 'grokbot',
  });
  assert.match(instructions, /get_context/);
  assert.match(instructions, /Grok Bot Routine webhook/);
  assert.doesNotMatch(instructions, /inbox\.ready/);
});
