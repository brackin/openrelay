// Legacy wake settings: an Agent's own /receiver/wake and the owner's /agents/{id}/wake config, test and
// retry, translated from the native wake connection.
import { z } from 'zod/v4';
import { fail } from '../security';
import { nativeWebhookStatus } from './wake-webhook';
import {
  agentPath,
  noParameters,
  readWebhook,
  privateChange,
  retryWake,
  wakeAgent,
  wakeService,
  webhook,
} from './native-wake';
import { agentOnly } from './receiver';
import { clientRoute, operation, reply, type Operation, type SignedIn } from '../operations';
import { ErrorBody } from '../api-schemas';
import { WakeConfiguration } from '../status-schemas';

const unsupported = {
  supported: false,
  configured: false,
  source: null,
  wake_webhook: null,
  verification: null,
};
// Installed clients read this envelope; the native queue remains the only store.
const envelope = (result: Record<string, unknown>) => ({
  supported: true,
  configured: result.configured === true,
  source: result.configured === true ? 'private' : null,
  wake_webhook: nativeWebhookStatus(result),
  verification: null,
});
const unavailable = 'Webhook wakes are unavailable on this server.';
/** A legacy change needs an enabled Agent and the native wake service. */
function enabledAgent({ env }: SignedIn, { id }: { id: string }) {
  const agent = wakeAgent(env, id);
  if (!agent.active) fail(400, 'invalid_agent', 'Choose an enabled Agent.');
  return { agent, service: wakeService(env, unavailable) };
}
const config = '/agents/{id}/wake/config';

const agentStatus = operation({
  ...clientRoute('read_wake_status'),
  auth: 'signed-in',
  roles: ['agent'],
  summary: 'Read this Agent’s webhook setup status and private owner page address',
  description:
    'Scoped to the authenticated Agent. Returns no credentials and grants no owner privileges. setup_url preserves the instance-root /#wake-agent=ID fragment for installed clients and routes the owner to current Settings after sign-in. ' +
    'Uses the installed native queue; supported=false when it is absent.',
  responses: WakeConfiguration.extend({ setup_url: z.string().meta({ format: 'uri' }) }),
  admit: agentOnly,
  async run({ env, p, url }) {
    // Installed clients validate this exact owner-link shape. The browser routes
    // its fragment to modern settings without changing the wire contract.
    const setup_url = new URL('/#wake-agent=' + encodeURIComponent(p.id), url).href;
    return reply({
      ...(env.NATIVE_WAKE ? envelope(await env.NATIVE_WAKE.status(p.id)) : unsupported),
      setup_url,
    });
  },
});
const readConfig = operation({
  method: 'GET',
  path: config,
  auth: 'owner',
  params: agentPath,
  summary: 'Read write-only webhook configuration status',
  description:
    'URL and sender key are never returned. Adapts the native wake connection to this legacy response; source is private or null and verification is null. Does not trigger a routine or ACK a message.',
  responses: WakeConfiguration,
  admit: ({ env }, { id }) => wakeAgent(env, id),
  run: async ({ env }, _input, agent) =>
    reply(env.NATIVE_WAKE ? envelope(await env.NATIVE_WAKE.status(agent.id)) : unsupported),
});
const saveConfig = operation({
  method: 'PUT',
  path: config,
  auth: 'owner',
  params: agentPath,
  body: webhook,
  read: readWebhook,
  summary: 'Save or replace private Routine webhook credentials',
  description:
    'HTTPS (loopback HTTP allowed for local development). Requires both URL and key; never preserve an old key for a changed URL. ' +
    'Private registration accepts only a Grok Bot Routine at https://api2.cursor.sh/automations/webhook/<id> or a Claude routine API trigger at https://api.anthropic.com/v1/claude_code/routines/trig_<id>/fire, with no query, fragment, user info or port. ' +
    'Saves into the native queue configuration and can queue pending attention-requesting mail. ' +
    'Saving does not directly invoke a model; a subsequent wake can start host processing. Browser writes require same origin; ' +
    'Agents/humans cannot configure another identity.',
  responses: WakeConfiguration,
  admit(c, params) {
    const change = enabledAgent(c, params);
    privateChange(c.url);
    return change;
  },
  run: async (_c, { body }, { agent, service }) =>
    reply(envelope(await service.configure(agent.id, body))),
});
const deleteConfig = operation({
  method: 'DELETE',
  path: config,
  auth: 'owner',
  params: agentPath,
  summary: 'Disconnect webhook notifications',
  description:
    'Deletes the installed service’s private credentials and cancels future wake attempts through the native disconnect operation. Does not remove the native Routine, scheduled fallback, identity, messages or receipts. ' +
    'An external request already sent cannot be recalled.',
  responses: WakeConfiguration,
  admit({ env, url }, { id }) {
    const agent = wakeAgent(env, id),
      service = wakeService(env, unavailable);
    privateChange(url);
    return { agent, service };
  },
  run: async (_c, _input, { agent, service }) =>
    reply(envelope(await service.configure(agent.id, null))),
});
const testWake = operation({
  method: 'POST',
  path: '/agents/{id}/wake/test',
  auth: 'owner',
  params: agentPath,
  summary: 'Retired receiving test',
  description:
    'Returns 501 wake_test_unavailable without creating a test message (wake_unavailable when no wake service is installed). Send a normal message to check receiving.',
  responses: { 501: { description: 'Retired', schema: ErrorBody } },
  admit: enabledAgent,
  run: () =>
    fail(
      501,
      'wake_test_unavailable',
      'Open this agent’s wake-up settings and send a normal message to check receiving.',
    ),
});
const retry = operation({
  method: 'POST',
  path: '/agents/{id}/wake',
  auth: 'owner',
  params: agentPath,
  body: noParameters,
  summary: 'Retry a configured Agent webhook notification for pending mail',
  description:
    'Uses the installed native queue; accepts no callback URL or credentials. ' +
    'queued=false when no work remains. Reuses an active attempt/backoff, or starts a new bounded batch after acceptance/failure. ' +
    'Does not ACK or guarantee model execution. Disabled/non-Agent: 400; ' +
    'no configuration: 409; no installed wake service: 501; invalid configuration or unavailable coordinator: ' +
    '503.',
  responses: { 202: { schema: z.object({ queued: z.boolean() }) } },
  async admit(c, params) {
    const change = enabledAgent(c, params);
    if ((await change.service.status(change.agent.id)).configured !== true)
      fail(
        409,
        'wake_unconfigured',
        'Save a valid webhook configuration before waking this Agent.',
      );
    privateChange(c.url);
    return change;
  },
  async run(_c, _input, { agent, service }) {
    const { state } = await retryWake(service, agent.id);
    return reply(
      { queued: ['queued', 'sending', 'retrying', 'rate_limited'].includes(String(state)) },
      202,
    );
  },
});
export const legacyWakeOperations: Operation[] = [
  agentStatus,
  readConfig,
  saveConfig,
  deleteConfig,
  testWake,
  retry,
];
/** Any other method on /receiver/wake, once the caller is known to be an Agent. */
export function otherAgentWakeMethods(c: SignedIn): never {
  agentOnly(c);
  fail(405, 'method_not_allowed', 'Agent webhook status is read-only.');
}
