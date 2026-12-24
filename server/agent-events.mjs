// @ts-check
// Authenticated agent wake invalidation stream (SSE): per-agent mailbox hints, connection
// limits, heartbeats and token revalidation. Carries no message data; listeners read the
// authoritative mailbox through the normal APIs.
import { SseHub } from './sse-hub.mjs';

export class AgentEventsService extends SseHub {
  /** @param {import('./sse-hub.mjs').SseHubOptions} [options] */
  constructor(options = {}) {
    super({
      maxPerPrincipal: 4,
      ...options,
      eventName: 'inbox',
      messages: {
        unauthorized: 'Access key is invalid, expired, or revoked.',
        limit: 'Too many live receiver connections. Use periodic checks.',
        unavailable: 'Live receiver updates are restarting. Use periodic checks.',
      },
    });
  }
}
