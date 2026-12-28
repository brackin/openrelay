import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  invitationHandoff,
  inviteCommand,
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
