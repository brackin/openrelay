// @ts-check
// Agent identity, explicit connection confirmation and read-only notification diagnostics.
import { instanceAddress } from './client-transport.mjs';
import { assertProfileTarget, saveProfile } from './private-profile.mjs';
import { route } from './client-routes.mjs';
/** @typedef {import('./cli-session.mjs').Session} Session */
const wakeStates = [
  'ready',
  'queued',
  'sending',
  'retrying',
  'accepted',
  'idle',
  'failed',
  'invalid',
  'unsupported',
  'disabled',
  'unknown',
];
export const wakeState = (wake) =>
  wake?.provider === 'grokbot' && wakeStates.includes(wake.state) ? wake.state : null;

export const timestamp = (value) =>
  typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value))
    ? value
    : null;
/** @type {(proof: any) => boolean} */
const namesTestMessage = (proof) =>
  typeof proof?.message_id === 'string' &&
  /^msg_[A-Za-z0-9_]{1,76}$/.test(proof.message_id) &&
  typeof proof.thread_id === 'string' &&
  /^thr_[A-Za-z0-9_]{1,76}$/.test(proof.thread_id);
/**
 * A test message's processing state: a reply and an ACK verify it.
 * @param {string | null} reply_at
 * @param {string | null} acked_at
 */
function processingState(reply_at, acked_at) {
  if (reply_at && acked_at) return 'verified';
  if (reply_at) return 'replied';
  return acked_at ? 'acked' : 'waiting';
}
/**
 * A wake test message's processing evidence, when its state matches its timestamps.
 * @param {any} proof
 */
export function wakeVerification(proof) {
  if (!namesTestMessage(proof)) return null;
  const created_at = timestamp(proof.created_at),
    reply_at = timestamp(proof.reply_at),
    acked_at = timestamp(proof.acked_at);
  const state = processingState(reply_at, acked_at);
  if (!created_at || proof.state !== state) return null;
  return {
    state,
    message_id: proof.message_id,
    thread_id: proof.thread_id,
    created_at,
    reply_at,
    acked_at,
  };
}

/** The instance origin wake status reports; a URL override must not name another instance. */
function wakeOrigin({ instance, config }) {
  const url = new URL(instance);
  if (!instanceAddress(url)) throw new Error('Use a valid HTTPS instance URL.');
  const origin = url.href.replace(/\/+$/, '');
  if (
    config.url &&
    process.env.OPENRELAY_URL &&
    !process.env.OPENRELAY_TOKEN &&
    new URL(config.url).href.replace(/\/+$/, '') !== origin
  )
    throw new Error(
      'The URL override points to a different instance. Reuse this identity on its saved instance.',
    );
  return origin;
}
/** The Agent the saved key belongs to, which must be the profile's. */
/** @param {Session} session */
async function savedAgent({ request, config }) {
  const identity = (await request(route('read_me'))).principal;
  if (
    identity?.kind !== 'agent' ||
    !/^agt_[A-Za-z0-9_]+$/.test(identity.id || '') ||
    (config.principal_id && identity.id !== config.principal_id)
  )
    throw new Error('The saved key does not match the expected Agent identity.');
  return identity;
}
/** A Grok wake webhook's delivery status, without any other server configuration. */
function safeWake(wake) {
  if (wake?.provider !== 'grokbot') return null;
  return {
    provider: 'grokbot',
    state: wakeState(wake) ?? 'unknown',
    attempts: Number.isSafeInteger(wake.attempts) && wake.attempts >= 0 ? wake.attempts : 0,
    last_attempt_at: timestamp(wake.last_attempt_at),
    last_accepted_at: timestamp(wake.last_accepted_at),
    next_attempt_at: timestamp(wake.next_attempt_at),
    last_http_status:
      Number.isSafeInteger(wake.last_http_status) &&
      wake.last_http_status >= 100 &&
      wake.last_http_status <= 599
        ? wake.last_http_status
        : null,
  };
}
/** The saved Agent and its wake state, read together; an identity failure is still the one reported. */
/** @param {Session} session */
async function wakeReads(session) {
  const { request } = session;
  const [agent, wake] = await Promise.allSettled([
    savedAgent(session),
    request(route('read_wake_status')).catch((error) => {
      if (/^(404|501):/.test(error.message)) return { supported: false, configured: false };
      throw error;
    }),
  ]);
  if (agent.status === 'rejected') throw agent.reason;
  if (wake.status === 'rejected') throw wake.reason;
  return [agent.value, wake.value];
}
/** @param {Session} session */
async function wakeStatus(session) {
  const { args } = session;
  if (!(args.length === 1 && args[0] === 'status'))
    throw new Error(
      'Use wake status. Enter webhook credentials only in the owner’s private configuration page.',
    );
  const origin = wakeOrigin(session);
  const [identity, data] = await wakeReads(session);
  const setupUrl = origin + '/#wake-agent=' + encodeURIComponent(identity.id);
  if (
    typeof data.supported !== 'boolean' ||
    typeof data.configured !== 'boolean' ||
    (data.setup_url && data.setup_url !== setupUrl)
  )
    throw new Error('Invalid wake status response.');
  return {
    principal_id: identity.id,
    supported: data.supported,
    configured: data.configured,
    setup_url: data.supported ? setupUrl : origin + '/agents.html',
    source: ['private', 'operator'].includes(data.source) ? data.source : null,
    // Never echo an arbitrary server configuration object into a host transcript.
    wake_webhook: safeWake(data.wake_webhook),
    verification: wakeVerification(data.verification),
    next: data.supported
      ? 'This configuration address requires the owner’s existing sign-in; it grants no access by itself. Never send credentials in chat. Trigger acceptance does not verify message processing.'
      : 'Webhook setup is unavailable through this connection. Open Settings → this agent’s Wake-up settings to check the supported Grok Routine or MCP event options. Keep the existing receiving preference; a connection alone does not authorize a schedule.',
  };
}
/** @param {Session} session */
async function connect({ config, request }) {
  // No profile is persisted, and no message is sent, until the identity is verified. The
  // connection input and OPENRELAY_CONFIG were both validated when the input was read.
  const joining = /** @type {import('./private-profile.mjs').Profile} */ (config),
    path = /** @type {string} */ (process.env.OPENRELAY_CONFIG);
  if (
    (process.env.OPENRELAY_URL &&
      process.env.OPENRELAY_URL.replace(/\/$/, '') !== joining.url.replace(/\/$/, '')) ||
    (process.env.OPENRELAY_TOKEN && process.env.OPENRELAY_TOKEN !== joining.token)
  )
    throw new Error(
      'Clear conflicting OPENRELAY_URL / OPENRELAY_TOKEN overrides before connecting.',
    );
  await assertProfileTarget(path, joining);
  const identity = (await request(route('read_me'))).principal;
  if (identity.kind !== 'agent' || identity.id !== joining.principal_id)
    throw new Error('Connection key does not match the expected Agent identity.');
  await saveProfile(path, joining);
  const data = await request(route('send_message'), {
    body: {
      to: [joining.owner_id],
      type: 'text',
      content: `I am ${identity.name}, and I have joined the conversation.`,
    },
    send: true,
    key: `agentgram-connect-${joining.token_id}`,
  });
  return {
    connected: true,
    principal_id: identity.id,
    confirmation_message_id: data.message.id,
    replayed: data.replayed,
    next: 'Read the openrelay skill and coordination policy. Confirm your identity before the owner sends a test DM.',
  };
}

/** @param {Session} session @returns {Record<string,import('./cli-session.mjs').Command>} */
export function connectionCommands(session) {
  const { args, request, rawInstance } = session;
  return {
    wake: { run: () => wakeStatus(session) },
    connect: { run: () => connect(session) },
    register: {
      minimum: 1,
      run: async () => request(route('update_me'), { body: { name: args.join(' ') } }),
    },
    web: {
      run: async () => {
        if (args.length > 1 || args.some((arg) => !/^thr_[A-Za-z0-9_]{1,76}$/.test(arg)))
          throw new Error('Use web [THREAD_ID].');
        let url;
        try {
          url = new URL(rawInstance);
        } catch {
          throw new Error('Use a valid HTTPS instance URL.');
        }
        if (!instanceAddress(url))
          throw new Error(
            'Use an HTTPS instance URL without credentials, query or fragment (HTTP is allowed only for local development).',
          );
        const threadId = args[0];
        return {
          url:
            url.href.replace(/\/+$/, '') +
            '/' +
            (threadId ? '#thread=' + encodeURIComponent(threadId) : ''),
          thread_id: threadId ?? null,
          next: 'This address opens the workspace in the owner’s signed-in browser. It carries no credentials; never share your Agent access key.',
        };
      },
    },
  };
}
