import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApplication } from '../../../server/app.mjs';
import { worker } from '../../helpers/worker.mjs';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { jsonInit } from '../../helpers/http.mjs';
import { runRelayAgent } from '../../../examples/shared/relay-agent.mjs';
import { handleEchoMessage } from '../../../examples/echo-bot/index.mjs';

async function waitFor(check, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(40);
  }
  throw new Error('Timed out waiting for starter agent response.');
}

test('starter echo-bot connects over live SSE, replies to DMs and channel mentions, and ACKs deliveries', async (t) => {
  const root = await tempDirectory(t, 'openrelay-starter-agent-');
  const secret = 'starter-agent-test-setup-secret-value';
  const app = await createApplication({
    worker,
    databasePath: join(root, 'server.sqlite'),
    setupSecret: secret,
    publicUrl: 'http://127.0.0.1',
    assetsDirectory: resolve('public'),
    migrationsDirectory: resolve('migrations'),
  });
  await new Promise((done) => app.server.listen(0, '127.0.0.1', done));
  t.after(() => app.close());

  const base = 'http://127.0.0.1:' + app.server.address().port;
  async function api(path, key, method = 'GET', body) {
    const headers = path === '/messages' ? { 'Idempotency-Key': crypto.randomUUID() } : {};
    const response = await fetch(base + '/api/v1' + path, jsonInit({ key, method, body, headers }));
    return { status: response.status, data: await response.json().catch(() => null) };
  }

  const owner = (await api('/setup', null, 'POST', { name: 'Founder', setup_secret: secret })).data;
  const created = (await api('/agents', owner.access_key, 'POST', { name: 'Echo' })).data;
  const agentId = created.principal.id;
  const agentKey = created.token.token;

  const controller = new AbortController();
  const running = runRelayAgent({
    url: base,
    token: agentKey,
    pollIntervalMs: 60_000,
    signal: controller.signal,
    onMessage: handleEchoMessage,
    log: () => {},
  });
  t.after(async () => {
    controller.abort();
    await running.catch(() => {});
  });

  // Wait for the live SSE stream to appear on Settings receiving status.
  await waitFor(async () => {
    const { data } = await api('/agents/receiving', owner.access_key);
    const entry = data.items.find((item) => item.id === agentId);
    return entry?.event_stream?.connected === true;
  });

  // 1. Send a DM and confirm sub-second live reply + ACK.
  const dm = (
    await api('/messages', owner.access_key, 'POST', {
      to: [agentId],
      type: 'text',
      content: 'Hello Echo via DM',
    })
  ).data.message;

  const dmReply = await waitFor(async () => {
    const { data } = await api(`/threads/${dm.thread_id}`, owner.access_key);
    return data.items.find((item) => item.sender_id === agentId);
  });
  assert.equal(dmReply.content, 'Echo received from Founder: Hello Echo via DM');

  // 2. Mention the agent in Team and confirm reply lands in the topic thread.
  const teamPost = (
    await api('/messages', owner.access_key, 'POST', {
      thread_id: 'thr_team',
      type: 'text',
      content: '@Echo status check',
      mentions: [agentId],
    })
  ).data.message;

  const teamReply = await waitFor(async () => {
    const { data } = await api(`/topics/${teamPost.id}`, owner.access_key);
    return data.items.find((item) => item.sender_id === agentId);
  });
  assert.equal(teamReply.topic_root_id, teamPost.id);
  assert.equal(teamReply.content, 'Echo received from Founder: @Echo status check');

  // 3. Confirm both deliveries were ACKed.
  await waitFor(async () => {
    const { data } = await api('/agents/receiving', owner.access_key);
    const entry = data.items.find((item) => item.id === agentId);
    return entry?.pending_count === 0;
  });

  // 4. Clean disconnect drops live stream status back to false.
  controller.abort();
  await running;
  await waitFor(async () => {
    const { data } = await api('/agents/receiving', owner.access_key);
    const entry = data.items.find((item) => item.id === agentId);
    return entry?.event_stream?.connected === false;
  });
});
