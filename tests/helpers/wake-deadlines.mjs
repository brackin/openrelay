// Both wake transports use in-process callbacks. No requests leave this fixture.
import { conversationFixture, origin } from './conversation-api.mjs';
import { NativeWakeDispatcher } from '../../server/wake-dispatcher.mjs';
import { McpEventsService } from '../../server/mcp-events.mjs';

export async function wakeFixture(t) {
  const f = await conversationFixture(t);
  const calls = { native: [], events: [] };
  const wake = new NativeWakeDispatcher(f.db, {
    fetcher: async () => {
      calls.native.push(Date.now());
      return new Response(null, { status: 200 });
    },
  });
  const events = new McpEventsService(f.db, {
    fetcher: async (_url, { body }) => {
      const { type, challenge } = JSON.parse(body);
      if (type === 'verification') return Response.json({ challenge });
      calls.events.push(Date.now());
      return new Response(null, { status: 202 });
    },
  });
  f.env.NATIVE_WAKE = wake;
  f.env.MCP_EVENTS = events;
  await wake.configure(f.b.id, {
    provider: 'grokbot',
    url: 'https://api2.cursor.sh/automations/webhook/benchmark-fixture',
    token: 'fixture-only',
  });
  // Saving a target queues a check even with no pending messages. Finish setup before timing.
  f.db.exec('UPDATE native_wake_queue SET next_attempt_at=0');
  await wake.runOnce();
  await events.subscribe(
    { principalId: f.a.id, tokenId: 'tok_' + f.a.id, origin },
    {
      name: 'inbox.ready',
      arguments: {},
      delivery: {
        mode: 'webhook',
        url: 'https://example.com/fixture',
        secret: 'whsec_' + Buffer.alloc(32, 1).toString('base64'),
      },
    },
  );
  return { f, calls, wake, events };
}
