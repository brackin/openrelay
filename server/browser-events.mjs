// @ts-check
// Browser invalidation event stream (SSE): connection limits, heartbeats and debounced change
// signals. Carries no message data; browsers refetch through the normal APIs.
import { SseHub } from './sse-hub.mjs';

export class BrowserEventsService extends SseHub {
  /** @param {import('./sse-hub.mjs').SseHubOptions} [options] */
  constructor(options = {}) {
    super({
      maxPerPrincipal: 8,
      ...options,
      eventName: 'change',
      messages: {
        unauthorized: 'Your session has ended. Sign in again.',
        limit: 'Too many live browser connections. Use periodic refresh.',
        unavailable: 'Live updates are restarting. Use periodic refresh.',
      },
    });
  }
}
