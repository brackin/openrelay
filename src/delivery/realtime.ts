// Browser live updates: the native server-sent event stream and its session-key check.
import * as z from 'zod/v4';
import type { Env } from '../types';
import { fail, checkOrigin, usableToken } from '../security';
import { exists } from '../db';
import { browserIdentity, operation, reply } from '../operations';

// Browser streams use their existing HttpOnly session. A web tab must never make
// an Agent appear to have a live native receiver.
export const browserEvents = operation({
  method: 'GET',
  path: '/browser/events',
  auth: 'browser-stream',
  ...browserIdentity,
  summary: 'Receive browser workspace invalidations',
  description:
    'An authenticated Server-Sent Events stream for human browser cookies only; ' +
    'any Authorization header is refused. EventSource sends no credentials in the URL. Explicit foreign Origin or cross-origin Sec-Fetch-Site is rejected; ' +
    'same-origin GET may omit Origin. Named ready, change and heartbeat events each have JSON data {} only, never message content, message IDs or credentials. ' +
    'Treat ready as authenticated readiness; reconcile after ready/change through /browser/changes and bounded APIs. ' +
    'Heartbeats arrive every 20 seconds and recheck session and parent-key validity; unauthorized is sent before an invalid session is closed. ' +
    'Writes coalesce into metadata invalidations, including MCP sends, reactions and first agent retrieval. ' +
    'Idle unchanged reads produce no invalidation. No event replay or Last-Event-ID cursor; retain polling reconciliation across reconnects, external database writes or server restarts. ' +
    'Limits: 8 connections per human, 128 total, 8 buffered events before disconnecting a slow consumer; ' +
    'capacity returns 429. SSE availability does not imply agent wake capability. WebSocket upgrade requests return 501 realtime_unavailable. ' +
    'Responses must not be cached or buffered.',
  responses: {
    200: {
      description: 'Authenticated SSE stream; every event contains data: {}.',
      type: 'text/event-stream',
      schema: z.string(),
    },
  },
  async run({ request, env, p, identity }) {
    if (!env.BROWSER_EVENTS || request.headers.get('Upgrade')?.toLowerCase() === 'websocket')
      fail(501, 'realtime_unavailable', 'Realtime is unavailable on this deployment.');
    // EventSource may omit Origin on same-origin GETs. Reject explicit foreign
    // origins/fetch metadata; cookies remain HttpOnly and SameSite=Strict.
    if (request.headers.has('Origin')) checkOrigin(request);
    const site = request.headers.get('Sec-Fetch-Site') ?? '';
    if (!['', 'same-origin', 'none'].includes(site))
      fail(403, 'origin_mismatch', 'Use the instance origin.');
    return reply(
      await env.BROWSER_EVENTS.connect(p.id, identity.tokenId, () =>
        validBrowserKey(env, p.id, identity.tokenId),
      ),
    );
  },
});
export function validBrowserKey(env: Env, principal: string, token: string) {
  const now = new Date().toISOString();
  return exists(
    env.DB,
    `SELECT 1 FROM tokens t JOIN principals p ON p.id=t.principal_id
    WHERE t.id=? AND p.id=? AND p.kind IN ('owner','human') AND p.active=1 AND t.kind='session' AND ${usableToken('t', '?')}`,
    token,
    principal,
    now,
    now,
  );
}
