import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversationFixture, origin, worker } from '../../helpers/conversation-api.mjs';
import {
  invitationHandoff,
  inviteCommand,
  setupInstructions,
} from '../../../web/settings/agent-handoff.js';
import { oauthMismatchMessage } from '../../../web/settings/onboarding-checklist.js';

test('POST /pairings saves initial role and voice atomically and GET /coordination records last_context_at', async (t) => {
  const f = await conversationFixture(t);
  const created = await f.call('/pairings', {
    key: f.owner.key,
    body: {
      name: 'Scout',
      instructions: 'Compare options concisely.',
      voice: 'Direct and calm.',
    },
  });
  assert.equal(created.status, 201);
  const agentId = created.data.principal.id;

  // Owner reads saved initial instructions immediately (before the agent even redeems).
  const saved = await f.call(`/agents/${agentId}/instructions`, { key: f.owner.key });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.version, 1);
  assert.equal(saved.data.instructions, 'Compare options concisely.');
  assert.equal(saved.data.voice, 'Direct and calm.');

  // Redeem the pairing link so the agent has a usable access key.
  const token = 'agt_' + crypto.randomUUID().replaceAll('-', '');
  const tokenHash = Buffer.from(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)),
  ).toString('hex');
  const redeemed = await f.call('/pairings/request', {
    key: '',
    body: { code: created.data.pairing.code, token_hash: tokenHash },
  });
  assert.equal(redeemed.status, 200);

  // Before calling /coordination, last_context_at is null.
  const before = (await f.call('/agents/receiving', { key: f.owner.key })).data.items.find(
    (item) => item.id === agentId,
  );
  assert.equal(before.last_context_at, null);
  assert.equal(before.oauth_client, null);

  // First /coordination read delivers personal instructions AND records last_context_at.
  const policy = await f.call('/coordination', { key: token });
  assert.equal(policy.status, 200);
  assert.equal(policy.data.agent_instructions.instructions, 'Compare options concisely.');
  assert.equal(policy.data.agent_instructions.voice, 'Direct and calm.');

  const after = (await f.call('/agents/receiving', { key: f.owner.key })).data.items.find(
    (item) => item.id === agentId,
  );
  assert.ok(after.last_context_at, 'last_context_at should be recorded after reading policy');
});

test('OAuth approval saves initial role/voice and GET /agents/receiving reports loopback oauth_client', async (t) => {
  const f = await conversationFixture(t);
  // Create a browser session cookie for the owner.
  const sessionRes = await worker.fetch(
    new Request(origin + '/api/v1/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ access_key: f.owner.key }),
    }),
    f.env,
  );
  assert.equal(sessionRes.status, 200);
  const cookie = sessionRes.headers.getSetCookie()[0].split(';')[0];

  // Register a local Codex-style loopback OAuth client and authorize.
  const reg = await (
    await worker.fetch(
      new Request(origin + '/oauth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Codex',
          redirect_uris: ['http://127.0.0.1:41234/callback'],
          token_endpoint_auth_method: 'none',
        }),
      }),
      f.env,
    )
  ).json();

  const verifier = 'a'.repeat(64);
  const challenge = Buffer.from(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)),
  ).toString('base64url');
  const authUrl =
    `${origin}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(reg.client_id)}` +
    `&redirect_uri=${encodeURIComponent('http://127.0.0.1:41234/callback')}` +
    `&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256` +
    `&state=opaque-state&resource=${encodeURIComponent(origin + '/mcp')}&scope=agent:chat`;
  const authRes = await worker.fetch(new Request(authUrl), f.env);
  assert.equal(authRes.status, 302);
  const reqId = new URL(authRes.headers.get('Location')).searchParams.get('request');

  const approved = await worker.fetch(
    new Request(origin + '/api/v1/mcp/oauth/approve', {
      method: 'POST',
      headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        request_id: reqId,
        name: 'Dot',
        instructions: 'Monitor inbox events.',
        voice: 'Brief.',
      }),
    }),
    f.env,
  );
  assert.equal(approved.status, 200);
  const code = new URL((await approved.json()).redirect_url).searchParams.get('code');

  const tokenRes = await worker.fetch(
    new Request(origin + '/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: reg.client_id,
        redirect_uri: 'http://127.0.0.1:41234/callback',
        code_verifier: verifier,
        resource: origin + '/mcp',
      }),
    }),
    f.env,
  );
  assert.equal(tokenRes.status, 200);

  const receiving = await f.call('/agents/receiving', { key: f.owner.key });
  const dot = receiving.data.items.find((item) => item.name === 'Dot');
  assert.ok(dot);
  assert.deepEqual(dot.oauth_client, {
    name: 'Codex',
    redirect_host: '127.0.0.1:41234',
    is_loopback: true,
  });
  assert.match(oauthMismatchMessage(dot, 'chatgpt'), /local Codex \(127\.0\.0\.1:41234\)/);
  assert.equal(oauthMismatchMessage(dot, 'codex'), '');

  const saved = await f.call(`/agents/${dot.id}/instructions`, { key: f.owner.key });
  assert.equal(saved.data.instructions, 'Monitor inbox events.');
  assert.equal(saved.data.voice, 'Brief.');
});

test('unified prompts include auto-wake + optional MCP for Codex and MCP Events for Dot/ChatGPT', () => {
  const link = 'https://relay.example/#agent-invite=agp_fixture123';
  const codexCmd = inviteCommand('https://relay.example', 'agp_fixture123', {
    host: 'codex',
    autoWake: true,
  });
  assert.match(
    codexCmd,
    /openrelay join --invite 'https:\/\/relay\.example\/#agent-invite=agp_fixture123' codex --no-post/,
  );

  const { prompt } = invitationHandoff(
    link,
    { host: 'codex', id: 'agt_123', autoWake: true, includeMcp: true },
    'https://relay.example',
  );
  assert.match(prompt, /openrelay listen status --profile agt_123/);
  assert.match(prompt, /codex mcp add openrelay -- openrelay mcp --profile agt_123/);

  const dotPrompt = setupInstructions('https://relay.example', 'remote', {
    id: 'agt_123',
    host: 'chatgpt',
  });
  assert.match(dotPrompt, /get_context/);
  assert.match(dotPrompt, /inbox\.ready/);
  assert.match(dotPrompt, /attention_only: true/);
  assert.match(dotPrompt, /known_version/);
  assert.match(dotPrompt, /managed: true/);
  assert.match(dotPrompt, /include_peers: false/);
  assert.match(dotPrompt, /acknowledge_input/);
  assert.match(dotPrompt, /acknowledged_input/);
  assert.match(dotPrompt, /claim_delivery/);
  assert.match(dotPrompt, /wake_for/);
  assert.match(dotPrompt, /latest_message_id/);
  assert.match(dotPrompt, /wake\.coordination/);
  assert.match(dotPrompt, /acknowledge_message/);
  assert.match(dotPrompt, /new_attention:true/);
});
