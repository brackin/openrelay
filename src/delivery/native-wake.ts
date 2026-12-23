// Owner settings operations for native wake configuration; agents never see wake credentials.
import { z } from 'zod/v4';
import type { Env } from '../types';
import { body as jsonBody, fail, secureOrLocal } from '../security';
import { privateWebhookTarget } from './wake-webhook';
import { one, shape, text, num } from '../db';
import { operation, refuse, reply, segment, type Operation, type SignedIn } from '../operations';
import { NativeWakeStatus } from '../status-schemas';

export interface NativeWakeService {
  onMessage?(): void;
  status(principal: string): Promise<Record<string, unknown>>;
  configure(principal: string, value: unknown): Promise<Record<string, unknown>>;
  retry?(principal: string): Promise<Record<string, unknown>>;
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
/** The native wake service, which changes need. */
export function wakeService(
  env: Env,
  unavailable = 'Native wake delivery is unavailable on this server.',
): NativeWakeService {
  if (!env.NATIVE_WAKE) fail(501, 'wake_unavailable', unavailable);
  return env.NATIVE_WAKE;
}
/** Private wake credentials change only over HTTPS. */
export function privateChange(url: URL) {
  if (!secureOrLocal(url))
    fail(400, 'https_required', 'Use HTTPS to save private wake credentials.');
}
const invalidWebhook = {
  code: 'invalid_webhook',
  message:
    'Use a Grok Bot Routine webhook URL and sender key, or a Claude routine Fire URL and token.',
};
/** Private webhook credentials as privateWebhookTarget accepts them; readWebhook refuses an unreadable body alike. */
export const webhook = refuse(
  z
    .object({
      provider: z.unknown().meta({ enum: ['grokbot', 'claude'] }),
      url: z
        .unknown()
        .meta({ type: 'string', minLength: 1, maxLength: 2048, format: 'uri', writeOnly: true }),
      token: z.unknown().meta({ type: 'string', minLength: 1, maxLength: 4096, writeOnly: true }),
    })
    .transform((value, ctx) => {
      try {
        return privateWebhookTarget(value);
      } catch {
        ctx.addIssue({ code: 'custom', message: 'Unsupported webhook.' });
        return z.NEVER;
      }
    }),
  invalidWebhook,
);
export const readWebhook = (request: Request) =>
  jsonBody(request).catch(() => fail(400, invalidWebhook.code, invalidWebhook.message));
/** The body of a manual retry: none, or an empty object. */
export const noParameters = refuse(z.strictObject({}), {
  code: 'invalid_retry',
  message: 'No additional parameters are needed.',
}).optional();
export async function retryWake(service: NativeWakeService, agentId: string) {
  if (!service.retry)
    fail(501, 'wake_unavailable', 'Manual wake requests are unavailable on this server.');
  return service.retry(agentId);
}
/** Changes to an enabled Agent's connection. */
function enabledAgent({ env, url }: SignedIn, { id }: { id: string }) {
  const agent = wakeAgent(env, id),
    service = wakeService(env);
  privateChange(url);
  if (!agent.active) fail(400, 'invalid_agent', 'Choose an enabled agent.');
  return { agent, service };
}
const unsupported = {
  supported: false,
  configured: false,
  available_providers: [],
  provider: null,
  state: 'unsupported',
  automatic_wake: false,
};
const path = '/agents/{id}/native-wake';

const readConnection = operation({
  method: 'GET',
  path,
  auth: 'owner',
  params: agentPath,
  summary: 'Read a native server wake connection status',
  description:
    'Owner only. No URL or key is returned. unsupported on hosts without NATIVE_WAKE. pending_wake_count excludes historical quiet deliveries. Acceptance is separate from processing/ACK.',
  responses: NativeWakeStatus,
  admit: ({ env }, { id }) => wakeAgent(env, id),
  run: async ({ env }, _input, agent) =>
    reply(env.NATIVE_WAKE ? await env.NATIVE_WAKE.status(agent.id) : unsupported),
});
const saveConnection = operation({
  method: 'PUT',
  path,
  auth: 'owner',
  params: agentPath,
  body: webhook,
  read: readWebhook,
  summary: 'Configure or replace a native Routine wake connection',
  description:
    'Enabled agents only. provider grokbot takes a Grok Bot Routine at canonical HTTPS https://api2.cursor.sh/automations/webhook/<id> and its sender key; provider claude takes a Claude routine API trigger at https://api.anthropic.com/v1/claude_code/routines/trig_<id>/fire and its token. No query, fragment, user info or port. Credentials are private and write-only. A Claude fire starts a new routine session, so Claude wakes wait at least three minutes apart (20 an hour) and carry fixed text, never message content. Saving can queue outstanding attention-requesting deliveries. Software dispatch coalesces requests, applies retry/rate limits and never ACKs mail. Browser writes require same-origin; this API never configures a Muse adapter.',
  responses: NativeWakeStatus,
  admit: enabledAgent,
  run: async (_c, { body }, { agent, service }) => reply(await service.configure(agent.id, body)),
});
const disconnect = operation({
  method: 'DELETE',
  path,
  auth: 'owner',
  params: agentPath,
  summary: 'Disconnect a native wake connection',
  description:
    'Removes private destination credentials and cancels future attempts. An already sent request cannot be recalled. Identity, keys, messages and ACKs remain unchanged.',
  responses: NativeWakeStatus,
  admit({ env, url }, { id }) {
    const agent = wakeAgent(env, id),
      service = wakeService(env);
    privateChange(url);
    return { agent, service };
  },
  run: async (_c, _input, { agent, service }) => reply(await service.configure(agent.id, null)),
});
const retry = operation({
  method: 'POST',
  path: path + '/retry',
  auth: 'owner',
  params: agentPath,
  body: noParameters,
  summary: 'Request another inbox check through the saved Routine',
  description:
    'Explicit owner action that can start an agent run. Requires an enabled agent and configured connection. No empty inbox wake, no ACK, no quota reset, and no reset of an already queued or uncertain delivery. Browser writes require same-origin.',
  responses: NativeWakeStatus,
  admit: enabledAgent,
  run: async (_c, _input, { agent, service }) => reply(await retryWake(service, agent.id)),
});
export const nativeWakeOperations: Operation[] = [
  readConnection,
  saveConnection,
  disconnect,
  retry,
];
/** Any other method on a native wake path, once the Agent is found. */
export function otherNativeWakeMethods({ env, path: requested }: SignedIn, agentId: string): never {
  wakeAgent(env, agentId);
  fail(
    405,
    'method_not_allowed',
    requested.endsWith('/retry') ? 'Use POST.' : 'Use GET, PUT, or DELETE.',
  );
}
