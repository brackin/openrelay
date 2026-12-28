// Owners manage wake connections. Agents can only read their own status.
import * as z from 'zod/v4';
import type { Env } from '../types';
import { body as jsonBody, fail, secureOrLocal } from '../security';
import { agentOnly } from './receiver';
import { nativeWebhookStatus } from './receiving';
import { validateNativeWakeTarget, INVALID_WAKE_TARGET } from '../../server/wake-target.mjs';
import { one, shape, text, num } from '../db';
import {
  ifMatch,
  receiptHeader,
  operation,
  refuse,
  reply,
  segment,
  type Operation,
  type SignedIn,
} from '../operations';
import { beginWrite, checkVersion } from '../write-receipts';
import { NativeWakeStatus, WakeConfiguration } from '../status-schemas';

export interface NativeWakeService {
  onMessage?(): void;
  status(principal: string): Promise<Record<string, unknown>>;
  configure(
    principal: string,
    value: unknown,
    approve?: (revision: string) => void,
  ): Promise<Record<string, unknown>>;
  retry?(principal: string, approve?: (revision: string) => void): Promise<Record<string, unknown>>;
}

/** An Agent's ID in a wake path; any longer ID is simply not found. */
export const agentPath = z.object({ id: segment.meta({ maxLength: 80 }) });
/** The Agent whose wake settings an owner opens. */
export function wakeAgent(env: Env, agentId: string) {
  const agent = one(
    env.DB,
    shape({ id: text, active: num }),
    "SELECT id,active FROM principals WHERE id=? AND kind='agent'",
    agentId,
  );
  if (!agent) fail(404, 'not_found', 'Agent not found.');
  return agent;
}
// Disabled agents may be disconnected. Saving or retrying requires an enabled agent.
function wakeChange({ env, url }: SignedIn, { id }: { id: string }) {
  const agent = wakeAgent(env, id);
  if (!env.NATIVE_WAKE)
    fail(501, 'wake_unavailable', 'Native wake delivery is unavailable on this server.');
  if (!secureOrLocal(url))
    fail(400, 'https_required', 'Use HTTPS to save private wake credentials.');
  return { agent, service: env.NATIVE_WAKE };
}
function enabledAgent(ctx: SignedIn, params: { id: string }) {
  const change = wakeChange(ctx, params);
  if (!change.agent.active) fail(400, 'invalid_agent', 'Choose an enabled agent.');
  return change;
}
const invalidWebhook = {
  code: 'invalid_webhook',
  message: INVALID_WAKE_TARGET,
};
const webhook = refuse(
  z
    .object({
      provider: z.unknown().meta({ enum: ['grokbot', 'claude', 'webhook'] }),
      url: z
        .unknown()
        .meta({ type: 'string', minLength: 1, maxLength: 2048, format: 'uri', writeOnly: true }),
      token: z.unknown().meta({ type: 'string', minLength: 1, maxLength: 4096, writeOnly: true }),
    })
    .transform((value, ctx) => {
      try {
        return validateNativeWakeTarget(value);
      } catch {
        ctx.addIssue({ code: 'custom', message: 'Unsupported webhook.' });
        return z.NEVER;
      }
    }),
  invalidWebhook,
);
const readWebhook = (request: Request) =>
  jsonBody(request).catch(() => fail(400, invalidWebhook.code, invalidWebhook.message));
const unsupported = {
  supported: false,
  configured: false,
  available_providers: [],
  provider: null,
  state: 'unsupported',
  automatic_wake: false,
};
const connection = {
  path: '/agents/{id}/native-wake',
  auth: 'owner',
  params: agentPath,
  responses: NativeWakeStatus,
} as const;

// The service checks this inside the transaction that changes the queue.
function approveChange(c: SignedIn, body: unknown) {
  return (revision: string) => {
    beginWrite(c, body);
    checkVersion(c.request, revision);
  };
}
const readConnection = operation({
  method: 'GET',
  ...connection,
  summary: 'Read a native server wake connection status',
  description:
    'Owner only. No URL or key is returned. unsupported on hosts without NATIVE_WAKE. pending_wake_count excludes historical quiet deliveries. Acceptance is separate from processing/ACK.',
  admit: ({ env }, { id }) => wakeAgent(env, id),
  run: async ({ env }, _input, agent) =>
    reply(env.NATIVE_WAKE ? await env.NATIVE_WAKE.status(agent.id) : unsupported),
});
const saveConnection = operation({
  headers: { ...receiptHeader, ...ifMatch('native wake revision') },
  method: 'PUT',
  ...connection,
  body: webhook,
  read: readWebhook,
  summary: 'Configure or replace a native Routine wake connection',
  description:
    'Enabled agents only. provider grokbot takes a Grok Bot Routine at canonical HTTPS https://api2.cursor.sh/automations/webhook/<id> and its sender key; provider claude takes a Claude routine API trigger at https://api.anthropic.com/v1/claude_code/routines/trig_<id>/fire and its token; provider webhook takes any canonical public HTTPS URL and a 16+ character HMAC-SHA256 signing secret (sent via X-OpenRelay-Timestamp and X-OpenRelay-Signature). No query, fragment, user info or port. Credentials are private and write-only. A Claude fire starts a new routine session, so Claude wakes wait at least three minutes apart (20 an hour) and carry fixed text, never message content. Saving can queue outstanding attention-requesting deliveries. Software dispatch coalesces requests, applies retry/rate limits and never ACKs mail. Browser writes require same-origin; this API never configures a Muse adapter.',
  admit: enabledAgent,
  run: async (_c, { body }, { agent, service }) =>
    reply(await service.configure(agent.id, body, approveChange(_c, body))),
});
const disconnect = operation({
  headers: { ...receiptHeader, ...ifMatch('native wake revision') },
  method: 'DELETE',
  ...connection,
  summary: 'Disconnect a native wake connection',
  description:
    'Removes private destination credentials and cancels future attempts. An already sent request cannot be recalled. Identity, keys, messages and ACKs remain unchanged.',
  admit: wakeChange,
  run: async (_c, _input, { agent, service }) =>
    reply(await service.configure(agent.id, null, approveChange(_c, null))),
});
const retry = operation({
  headers: { ...receiptHeader, ...ifMatch('native wake revision') },
  method: 'POST',
  ...connection,
  path: connection.path + '/retry',
  body: refuse(z.strictObject({}), {
    code: 'invalid_retry',
    message: 'No additional parameters are needed.',
  }).optional(),
  summary: 'Request another inbox check through the saved Routine',
  description:
    'Explicit owner action that can start an agent run. Requires an enabled agent and configured connection. No empty inbox wake, no ACK, no quota reset, and no reset of an already queued or uncertain delivery. Browser writes require same-origin.',
  admit: enabledAgent,
  async run(_c, _input, { agent, service }) {
    if (!service.retry)
      fail(501, 'wake_unavailable', 'Manual wake requests are unavailable on this server.');
    return reply(await service.retry(agent.id, approveChange(_c, null)));
  },
});
export const nativeWakeOperations: Operation[] = [
  readConnection,
  saveConnection,
  disconnect,
  retry,
];
/** Refuses any other method on a wake settings path, once the Agent is found. */
export const otherWakeMethods =
  (allowed: string) =>
  ({ env, path }: SignedIn, agentId: string): never => {
    wakeAgent(env, agentId);
    fail(405, 'method_not_allowed', path.endsWith('/retry') ? 'Use POST.' : `Use ${allowed}.`);
  };

export const agentWakeStatus = operation({
  client: 'read_wake_status',
  auth: 'signed-in',
  roles: ['agent'],
  summary: 'Read this Agent’s webhook setup status and private owner page address',
  description:
    'Scoped to the authenticated Agent. Returns no credentials and grants no owner privileges. setup_url preserves the instance-root /#wake-agent=ID fragment for installed clients and routes the owner to current Settings after sign-in. ' +
    'Uses the installed native queue; supported=false when it is absent.',
  responses: WakeConfiguration.extend({ setup_url: z.string().meta({ format: 'uri' }) }),
  admit: agentOnly,
  async run({ env, p, url }) {
    const status = env.NATIVE_WAKE ? await env.NATIVE_WAKE.status(p.id) : null;
    const configured = status?.configured === true;
    return reply({
      supported: !!status,
      configured,
      source: configured ? 'private' : null,
      wake_webhook: status ? nativeWebhookStatus(status) : null,
      verification: null,
      setup_url: new URL('/#wake-agent=' + encodeURIComponent(p.id), url).href,
    });
  },
});
/** Any other method on /receiver/wake, once the caller is known to be an Agent. */
export function otherAgentWakeMethods(c: SignedIn): never {
  agentOnly(c);
  fail(405, 'method_not_allowed', 'Agent webhook status is read-only.');
}
