// MCP Events subscription methods and the owner-only event wake settings operations.
import { ProtocolError, type McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import { fail, secureOrLocal } from '../security';
import { record } from '../db';
import { operation, refuse, reply, type Operation, type SignedIn } from '../operations';
import { agentPath, wakeAgent } from '../delivery/native-wake';
import { EventWakeStatus } from '../status-schemas';

interface McpEventContext {
  principalId: string;
  tokenId: string;
  origin: string;
}
export interface McpEventsService {
  onMessage?(): void;
  list(context: McpEventContext, params: unknown): Promise<Record<string, unknown>>;
  subscribe(context: McpEventContext, params: unknown): Promise<Record<string, unknown>>;
  unsubscribe(context: McpEventContext, params: unknown): Promise<Record<string, unknown>>;
  status(principal: string): Promise<Record<string, unknown>>;
  disconnect(principal: string, subscriptionId?: string): Promise<Record<string, unknown>>;
  retry(principal: string, subscriptionId?: string): Promise<Record<string, unknown>>;
}

/** Protocol metadata is not subscription identity or a caller-selected owner. */
const withoutMeta = (params: unknown) =>
  record(params)
    ? Object.fromEntries(Object.entries(params).filter(([key]) => key !== '_meta'))
    : (params ?? {});
/** The messages for the error codes an event service may report; any other failure is -32603. */
const eventErrors = new Map([
  [-32015, 'Callback verification failed.'],
  [-32602, 'Invalid event subscription request.'],
  [-32001, 'This connection cannot manage that subscription.'],
  [-32000, 'Event subscription could not be updated.'],
]);
/** The protocol error for a failed event service call, keeping only its code and a short reason. */
function eventError(error: unknown) {
  const failure = record(error) ? error : {};
  const code =
    typeof failure.code === 'number' && eventErrors.has(failure.code) ? failure.code : -32603;
  const reason =
    typeof failure.reason === 'string' && /^[a-z_]{1,80}$/.test(failure.reason)
      ? failure.reason
      : 'unavailable';
  return new ProtocolError(code, eventErrors.get(code) ?? 'Event service is unavailable.', {
    reason,
  });
}

/** Draft MCP Events uses outbound callbacks; it does not open a streaming session. */
export function registerMcpEvents(
  server: McpServer,
  service: McpEventsService | undefined,
  context: McpEventContext,
) {
  if (!service) return;
  const capabilities = { tools: { listChanged: false }, events: {} };
  server.server.registerCapabilities(capabilities);
  for (const method of ['list', 'subscribe', 'unsubscribe'] as const) {
    server.server.setRequestHandler('events/' + method, { params: z.unknown() }, async (params) => {
      try {
        return await service[method](context, withoutMeta(params));
      } catch (error) {
        throw eventError(error);
      }
    });
  }
}

const unsupported = {
  supported: false,
  configured: false,
  active_subscriptions: 0,
  subscriptions: [],
  automatic_wake: false,
  pending_count: 0,
};
/** The callbacks an owner stops or retries: one of this Agent's subscriptions, or all of them. */
const selection = refuse(
  z.strictObject({
    subscription_id: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[A-Za-z0-9_-]{1,100}$/)
      .optional()
      .describe(
        'Optional subscription owned by this agent; omit to select all of this agent’s subscriptions.',
      ),
  }),
  { code: 'invalid_subscription', message: 'Choose an existing subscription.' },
).optional();
/** Changing event wake-ups needs the events service and HTTPS. */
function eventService({ env, url }: SignedIn, { id }: { id: string }) {
  const agent = wakeAgent(env, id);
  if (!env.MCP_EVENTS)
    fail(501, 'events_unavailable', 'MCP event wake-ups are unavailable on this server.');
  if (!secureOrLocal(url)) fail(400, 'https_required', 'Use HTTPS to change wake-up connections.');
  return { agent, service: env.MCP_EVENTS };
}
const path = '/agents/{id}/event-wake';

const readEvents = operation({
  method: 'GET',
  path,
  auth: 'owner',
  params: agentPath,
  summary: 'Read redacted MCP Events wake-up status',
  description:
    'Subscriptions are created by the authenticated MCP host through events/subscribe. Never returns callback URLs or signing secrets. Configured/active is distinct from accepted and handled. Pending count includes only attention-requesting deliveries.',
  responses: EventWakeStatus,
  admit: ({ env }, { id }) => wakeAgent(env, id),
  run: async ({ env }, _input, agent) =>
    reply(env.MCP_EVENTS ? await env.MCP_EVENTS.status(agent.id) : unsupported),
});
const disconnectEvents = operation({
  method: 'DELETE',
  path,
  auth: 'owner',
  params: agentPath,
  body: selection,
  summary: 'Disconnect selected MCP Events callbacks',
  description:
    'Stops selected callbacks and deletes their credentials without changing the inbox, agent identity, or Grok Routine. Browser writes require same-origin. An already sent callback cannot be recalled.',
  responses: EventWakeStatus,
  admit: eventService,
  run: async (_c, { body }, { agent, service }) =>
    reply(await service.disconnect(agent.id, body?.subscription_id)),
});
const retryEvents = operation({
  method: 'POST',
  path: path + '/retry',
  auth: 'owner',
  params: agentPath,
  body: selection,
  summary: 'Request another inbox check through MCP Events',
  description:
    'Explicit owner action that can start an agent run. No ACK or quota reset; pending transport retries retain their stable event IDs. No callback is sent for an empty attention inbox. Expired or revoked subscriptions must reconnect.',
  responses: EventWakeStatus,
  admit: eventService,
  async run(_c, { body }, { agent, service }) {
    if (!agent.active) fail(400, 'invalid_agent', 'Choose an enabled agent.');
    return reply(await service.retry(agent.id, body?.subscription_id));
  },
});
export const eventWakeOperations: Operation[] = [readEvents, disconnectEvents, retryEvents];
/** Any other method on an event wake path, once the Agent is found. */
export function otherEventWakeMethods({ env, path: requested }: SignedIn, agentId: string): never {
  wakeAgent(env, agentId);
  fail(
    405,
    'method_not_allowed',
    requested.endsWith('/retry') ? 'Use POST.' : 'Use GET or DELETE.',
  );
}
