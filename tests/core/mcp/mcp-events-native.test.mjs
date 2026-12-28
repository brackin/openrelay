import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { worker } from '../../helpers/worker.mjs';
import { createApplication } from '../../../server/app.mjs';

const meta = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'Native events fixture', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

for (const modern of [false, true])
  test(
    `native HTTP ${modern ? 'modern' : 'legacy'} MCP events keep addressed inbox work durable through delivery and restart`,
    { timeout: 30000 },
    async (t) => {
      const reservation = createServer();
      await new Promise((resolveListen) => reservation.listen(0, '127.0.0.1', resolveListen));
      const port = reservation.address().port;
      await new Promise((resolveClose) => reservation.close(resolveClose));
      const base = `http://127.0.0.1:${port}`;
      const directory = await mkdtemp(join(tmpdir(), 'apc-native-events-'));
      const setupSecret = 'native-events-fixture-setup-secret';
      let stamp = Date.now() + 10000,
        app,
        nextRequest = 0;
      const callbacks = new Map([
        ['https://callbacks.example.com/a', 'whsec_' + Buffer.alloc(32, 41).toString('base64')],
        ['https://callbacks.example.com/b', 'whsec_' + Buffer.alloc(32, 42).toString('base64')],
      ]);
      const received = [],
        verified = [];
      const fetcher = async (url, init) => {
        assert.ok(
          callbacks.has(url),
          'Only the injected HTTPS callback fixture can receive outbound requests',
        );
        const headers = new Headers(init.headers),
          body = JSON.parse(init.body);
        const expected =
          'v1,' +
          createHmac('sha256', Buffer.from(callbacks.get(url).slice(6), 'base64'))
            .update(`${headers.get('webhook-id')}.${headers.get('webhook-timestamp')}.${init.body}`)
            .digest('base64');
        assert.equal(headers.get('webhook-signature'), expected);
        assert.equal(headers.get('webhook-timestamp'), String(Math.floor(stamp / 1000)));
        assert.equal(headers.get('content-type'), 'application/json');
        assert.match(headers.get('x-mcp-subscription-id'), /^sub_[a-f0-9]{64}$/);
        assert.equal(init.method, 'POST');
        assert.equal(init.redirect, 'error');
        if (body.type === 'verification') {
          verified.push({ url, body });
          return Response.json({ challenge: body.challenge });
        }
        assert.equal(headers.get('webhook-id'), body.eventId);
        received.push({ url, body, subscription: headers.get('x-mcp-subscription-id') });
        return new Response(null, { status: 202 });
      };
      async function open() {
        app = await createApplication({
          worker,
          databasePath: join(directory, 'store.sqlite'),
          setupSecret,
          publicUrl: base,
          assetsDirectory: resolve('public'),
          migrationsDirectory: resolve('migrations'),
          wakeOptions: { autoStart: false },
          eventsOptions: { autoStart: false, fetcher, clock: () => stamp },
        });
        await new Promise((resolveListen) => app.server.listen(port, '127.0.0.1', resolveListen));
      }
      async function close() {
        if (!app) return;
        const closing = app;
        app = undefined;
        closing.server.closeAllConnections();
        await closing.close();
      }
      t.after(async () => {
        await close();
        await rm(directory, { recursive: true, force: true });
      });
      await open();
      async function api(path, { key, body, method = body === undefined ? 'GET' : 'POST' } = {}) {
        const response = await fetch(base + '/api/v1' + path, {
          method,
          headers: {
            ...(key ? { Authorization: 'Bearer ' + key } : {}),
            ...(body === undefined
              ? {}
              : {
                  'Content-Type': 'application/json',
                  'Idempotency-Key': 'native-events-' + ++nextRequest,
                }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const data = await response.json();
        assert.ok(response.ok, `${path}: ${response.status} ${JSON.stringify(data)}`);
        return data;
      }
      async function rpc(key, method, params = {}) {
        const response = await fetch(base + '/mcp', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + key,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            ...(modern
              ? {
                  'MCP-Method': method,
                  'MCP-Protocol-Version': '2026-07-28',
                  ...(params.name ? { 'MCP-Name': params.name } : {}),
                }
              : {}),
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: ++nextRequest,
            method,
            params: { ...params, ...(modern ? { _meta: meta } : {}) },
          }),
        });
        return { status: response.status, data: await response.json() };
      }
      async function eventRpc(agent, method, params) {
        const response = await rpc(agent.key, method, params);
        assert.equal(response.status, 200, JSON.stringify(response.data));
        assert.equal(response.data.error, undefined, JSON.stringify(response.data));
        return response.data.result;
      }
      async function call(agent, name, args = {}) {
        const result = await eventRpc(agent, 'tools/call', { name, arguments: args });
        assert.ok(!result.isError, JSON.stringify(result));
        return result.structuredContent ?? JSON.parse(result.content[0].text);
      }
      async function inbox(agent) {
        return (await call(agent, 'check_inbox', { attention_only: true })).items;
      }
      async function pump(advance = 3000) {
        stamp += advance;
        await app.events.runOnce();
      }
      const owner = await api('/setup', {
        body: { name: 'Native events owner', setup_secret: setupSecret },
      });
      async function agent(name, url) {
        const created = await api('/agents', { key: owner.access_key, body: { name } });
        return {
          id: created.principal.id,
          key: created.token.token,
          tokenId: created.token.id,
          url,
        };
      }
      const a = await agent('Native events Dot', 'https://callbacks.example.com/a');
      const b = await agent('Native events Peer', 'https://callbacks.example.com/b');
      assert.equal((await api('/team', { key: owner.access_key })).thread.id, 'thr_team');
      const status = (agent) =>
        api('/agents/' + agent.id + '/event-wake', { key: owner.access_key });
      const send = (body) =>
        api('/messages', { key: owner.access_key, body: { type: 'text', ...body } });
      const params = (agent) => ({
        name: 'inbox.ready',
        arguments: {},
        delivery: { mode: 'webhook', url: agent.url, secret: callbacks.get(agent.url) },
        ttlMs: 3600000,
      });
      const subscribe = t.mock.method(app.events, 'subscribe');
      for (const identity of [a, b]) {
        const discovered = await eventRpc(
          identity,
          modern ? 'server/discover' : 'initialize',
          modern
            ? {}
            : {
                protocolVersion: '2025-11-25',
                capabilities: {},
                clientInfo: { name: 'Native events fixture', version: '1' },
              },
        );
        assert.deepEqual(discovered.capabilities.events, {});
        assert.equal(discovered.ttlMs, modern ? 0 : undefined);
        assert.equal((await eventRpc(identity, 'events/list', {})).events[0].name, 'inbox.ready');
        const subscription = await eventRpc(identity, 'events/subscribe', params(identity));
        assert.deepEqual(subscribe.mock.calls.at(-1).arguments, [
          { principalId: identity.id, tokenId: identity.tokenId, origin: base },
          params(identity),
        ]);
        assert.match(subscription.id, /^sub_[a-f0-9]{64}$/);
        assert.equal(subscription.cursor, null);
        assert.equal(subscription.truncated, false);
        identity.subscription = subscription.id;
      }
      const { tools, ttlMs, cacheScope } = await eventRpc(a, 'tools/list', {});
      assert.ok(tools.some((tool) => tool.name === 'send_message'));
      assert.ok(tools.some((tool) => tool.name === 'add_reaction'));
      assert.equal(ttlMs, modern ? 60_000 : undefined);
      assert.equal(cacheScope, modern ? 'private' : undefined);
      const context = { name: 'get_context', arguments: {} };
      for (const identity of [a, b]) {
        const result = await eventRpc(identity, 'tools/call', context);
        assert.equal(result.structuredContent.me.id, identity.id);
        assert.equal(result.ttlMs, undefined);
        assert.equal(result.cacheScope, undefined);
      }
      assert.equal((await rpc('invalid-fixture-key', 'tools/list')).status, 401);
      assert.equal((await rpc(owner.access_key, 'tools/call', context)).status, 403);
      assert.equal(verified.length, 2);
      assert.notEqual(verified[0].body.challenge, verified[1].body.challenge);
      assert.equal((await rpc(owner.access_key, 'events/list')).status, 403);
      assert.equal((await rpc('invalid-fixture-key', 'events/list')).status, 401);

      const targeted = (
        await call(a, 'send_message', {
          thread_id: 'thr_team',
          mentions: [b.id],
          content: 'Only Peer should receive this confidential task detail.',
          idempotency_key: 'native-targeted',
        })
      ).message;
      await pump();
      assert.deepEqual(
        received.map((item) => item.url),
        [b.url],
      );
      assert.equal(received[0].subscription, b.subscription);
      const first = received[0].body;
      assert.deepEqual(Object.keys(first).sort(), [
        'cursor',
        'data',
        'eventId',
        'name',
        'timestamp',
      ]);
      assert.deepEqual(Object.keys(first.data).sort(), [
        'latest_message_id',
        'latest_sequence',
        'pending_count',
      ]);
      assert.equal(first.name, 'inbox.ready');
      assert.equal(first.cursor, null);
      assert.equal(first.data.pending_count, 1);
      assert.equal(first.data.latest_message_id, targeted.id);
      assert.ok(Number.isInteger(first.data.latest_sequence) && first.data.latest_sequence > 0);
      assert.ok(Number.isFinite(Date.parse(first.timestamp)));
      assert.ok(!JSON.stringify(first).includes('confidential task detail'));
      assert.deepEqual(
        (await inbox(b)).map((message) => message.id),
        [targeted.id],
      );
      assert.equal((await inbox(a)).length, 0);
      assert.equal((await status(b)).subscriptions[0].state, 'accepted');
      await pump(301000);
      assert.equal(
        received.length,
        1,
        'An accepted signal must not repeatedly invoke an agent while its messages remain pending',
      );
      assert.equal((await status(b)).subscriptions[0].stalled, true);
      assert.equal((await status(b)).pending_count, 1);

      const everyone = (
        await send({
          thread_id: 'thr_team',
          notify: 'all',
          content: 'An update explicitly addressed to Everyone.',
        })
      ).message;
      await pump();
      assert.deepEqual(
        received
          .slice(1)
          .map((item) => item.url)
          .sort(),
        [a.url, b.url],
      );
      assert.equal(received.findLast((item) => item.url === a.url).body.data.pending_count, 1);
      assert.equal(received.findLast((item) => item.url === b.url).body.data.pending_count, 2);
      assert.ok(
        received.slice(1).every((item) => item.body.data.latest_message_id === everyone.id),
      );
      const directA = (await send({ to: [a.id], content: 'A private update for Dot.' })).message;
      await pump();
      assert.equal(received.length, 3, 'The accepted batch still has unacknowledged messages');
      assert.equal((await status(a)).subscriptions[0].state, 'queued');
      await pump(45000);
      assert.equal(received.length, 4);
      assert.equal(received.at(-1).url, a.url);
      assert.equal(received.at(-1).body.data.latest_message_id, directA.id);
      assert.equal(received.at(-1).body.data.pending_count, 2);
      assert.deepEqual(
        (await inbox(a)).map((message) => message.id).sort(),
        [everyone.id, directA.id].sort(),
      );
      for (const message of await inbox(a))
        await call(a, 'acknowledge_message', { message_id: message.id });
      assert.equal((await status(a)).pending_count, 0);
      assert.equal((await status(a)).subscriptions[0].state, 'idle');
      assert.equal((await status(b)).pending_count, 2);

      const directB = (
        await send({ to: [b.id], content: 'This message must survive a restart before dispatch.' })
      ).message;
      await close();
      await open();
      assert.equal((await status(b)).subscriptions[0].id, b.subscription);
      assert.equal((await status(b)).subscriptions[0].state, 'queued');
      await pump();
      assert.equal(
        verified.length,
        2,
        'Restart keeps the verified subscription without an unsolicited callback handshake',
      );
      assert.equal(received.length, 5);
      assert.equal(received.at(-1).url, b.url);
      assert.equal(received.at(-1).body.data.pending_count, 3);
      assert.equal(received.at(-1).body.data.latest_message_id, directB.id);
      assert.deepEqual(
        (await inbox(b)).map((message) => message.id).sort(),
        [targeted.id, everyone.id, directB.id].sort(),
      );
      await pump();
      assert.equal(received.length, 5, 'Restart must not replay accepted wake batches');
      for (const message of await inbox(b))
        await call(b, 'acknowledge_message', { message_id: message.id });
      assert.equal((await status(b)).pending_count, 0);
      assert.equal((await status(b)).subscriptions[0].state, 'idle');

      await eventRpc(a, 'events/unsubscribe', {
        name: 'inbox.ready',
        arguments: {},
        delivery: { mode: 'webhook', url: a.url },
      });
      assert.equal((await status(a)).active_subscriptions, 0);
      const afterUnsubscribe = (
        await send({
          thread_id: 'thr_team',
          notify: 'all',
          content: 'Still available through the durable inbox.',
        })
      ).message;
      await pump();
      assert.equal(received.length, 6);
      assert.equal(received.at(-1).url, b.url);
      assert.deepEqual(
        (await inbox(a)).map((message) => message.id),
        [afterUnsubscribe.id],
      );
      assert.equal(
        (await status(a)).pending_count,
        1,
        'Unsubscribing removes automatic wake delivery without losing messages',
      );
    },
  );
