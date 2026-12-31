// @ts-check
// The inbox.ready wire contract. Keep request validation, signature formatting and challenge
// responses independent of the subscription store and its retry schedule.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { validateWebhookUrl } from './webhook-fetch.mjs';
/**
 * @typedef {{ url: string, secret: string, ttl: number }} Target
 * @typedef {{principalId:string, tokenId:string, origin:string, expected?:string|null, requestKey?:string|null}} EventContext
 */
export const EVENT = 'inbox.ready';
const DEFAULT_TTL = 86400000,
  MAX_TTL = 7 * DEFAULT_TTL,
  MIN_TTL = 60000;
/** @param {unknown} value @returns {value is Record<string, unknown>} */
const plain = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
export class McpEventError extends Error {
  /** @param {number} code @param {string} reason @param {string} [message] */
  constructor(code, reason, message = 'The event request could not be completed.') {
    super(message);
    this.name = 'McpEventError';
    this.code = code;
    this.reason = reason;
  }
}
/** @param {string} reason @returns {never} */
function invalid(reason) {
  throw new McpEventError(-32602, reason, 'Invalid event subscription parameters.');
}
/** @returns {never} */
export function denied() {
  throw new McpEventError(
    -32001,
    'unauthorized',
    'This connection cannot manage that event subscription.',
  );
}
/** @param {unknown} value @param {string[]} allowed @returns {value is Record<string, unknown>} */
function keys(value, allowed) {
  return (
    plain(value) && Object.keys(value).every((key) => allowed.includes(key) || key === '_meta')
  );
}
/** @param {unknown} secret */
function signingKey(secret) {
  if (typeof secret !== 'string' || !secret.startsWith('whsec_')) invalid('invalid_secret');
  const encoded = secret.slice(6);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) invalid('invalid_secret');
  const bytes = Buffer.from(encoded, 'base64');
  if (
    bytes.length < 24 ||
    bytes.length > 64 ||
    bytes.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')
  )
    invalid('invalid_secret');
  return bytes;
}
/** @param {Record<string,unknown>} params */
const isInboxEvent = (params) =>
  params.name === EVENT &&
  keys(params.arguments ?? {}, []) &&
  !Object.keys(params.arguments ?? {}).length;
/** @param {unknown} delivery @param {string[]} allowed @returns {delivery is Record<string,unknown>} */
const isWebhook = (delivery, allowed) => keys(delivery, allowed) && delivery.mode === 'webhook';
/** @param {unknown} value @returns {string} */
function callbackUrl(value) {
  try {
    return validateWebhookUrl(value).href;
  } catch {
    invalid('invalid_callback_url');
  }
}
// A subscription also needs a valid signing secret, no cursor and a positive TTL.
/**
 * @param {Record<string,unknown>} params
 * @param {unknown} secret
 */
function subscriptionTerms({ cursor, ttlMs }, secret) {
  if (typeof secret !== 'string') invalid('invalid_secret');
  signingKey(secret);
  if (cursor != null) invalid('unsupported_cursor');
  const ttl = ttlMs ?? DEFAULT_TTL;
  if (typeof ttl !== 'number' || !Number.isSafeInteger(ttl) || ttl <= 0) invalid('invalid_ttl');
  return { secret, ttl: Math.max(MIN_TTL, Math.min(MAX_TTL, ttl)) };
}
/** @overload @param {unknown} params @param {true} subscribe @returns {Target} */
/** @overload @param {unknown} params @param {false} subscribe @returns {{url:string,secret:undefined,ttl:number}} */
/** @param {unknown} params @param {boolean} subscribe */
export function parameters(params, subscribe) {
  if (
    !keys(
      params,
      subscribe
        ? ['name', 'arguments', 'delivery', 'cursor', 'ttlMs']
        : ['name', 'arguments', 'delivery'],
    )
  )
    invalid('invalid_parameters');
  if (!isInboxEvent(params)) invalid('invalid_event');
  if (!isWebhook(params.delivery, subscribe ? ['mode', 'url', 'secret'] : ['mode', 'url']))
    invalid('invalid_delivery');
  const url = callbackUrl(params.delivery.url);
  return subscribe
    ? { url, ...subscriptionTerms(params, params.delivery.secret) }
    : { url, secret: undefined, ttl: DEFAULT_TTL };
}
/**
 * Standard Webhooks headers. During a rotation, `previous` adds a second signature.
 * @param {{ id: string, subscriptionId: string, secret: string, previous: string | null, body: string }} event
 * @param {number} stamp
 */
export function signedHeaders({ id, subscriptionId, secret, previous, body }, stamp) {
  const seconds = String(Math.floor(stamp / 1000)),
    input = `${id}.${seconds}.${body}`;
  const signatures = [secret, ...(previous ? [previous] : [])].map(
    (key) => 'v1,' + createHmac('sha256', signingKey(key)).update(input).digest('base64'),
  );
  return {
    'Content-Type': 'application/json',
    'webhook-id': id,
    'webhook-timestamp': seconds,
    'webhook-signature': signatures.join(' '),
    'X-MCP-Subscription-Id': subscriptionId,
  };
}
const inboxReadyEvent = {
  name: EVENT,
  description:
    'Your connected agent has pending messages addressed to it, including direct messages, selected recipients, and Everyone. Bursts are combined into one inbox signal. For one pending message, claim_delivery with wake_for and latest_message_id can retrieve it with current instructions. For batches use start(attention_only:true, managed:true, include_peers:false) and claim_delivery before acting. Shared history alone does not trigger this event.',
  delivery: ['webhook'],
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  payloadSchema: {
    type: 'object',
    properties: {
      pending_count: { type: 'integer', minimum: 1 },
      latest_message_id: { type: 'string' },
      latest_sequence: { type: 'integer', minimum: 1 },
    },
    required: ['pending_count', 'latest_message_id', 'latest_sequence'],
    additionalProperties: false,
  },
};

const challengeFailed = () =>
  new McpEventError(-32015, 'challenge_failed', 'Callback verification failed.');
/** @param {string} raw */
function parsedChallenge(raw) {
  try {
    return JSON.parse(raw)?.challenge;
  } catch {
    return undefined; // A malformed response fails verification.
  }
}
/**
 * The callback must answer 2xx with the same challenge, in at most 4 KiB.
 * @param {Response} response @param {string} challenge
 */
export async function checkEcho(response, challenge) {
  if (!response.ok) throw challengeFailed();
  const raw = await response.text();
  if (Buffer.byteLength(raw) > 4096) throw challengeFailed();
  const echo = parsedChallenge(raw);
  if (
    typeof echo !== 'string' ||
    Buffer.byteLength(echo) !== Buffer.byteLength(challenge) ||
    !timingSafeEqual(Buffer.from(echo), Buffer.from(challenge))
  )
    throw challengeFailed();
}
/** @param {unknown} error */
export const verificationFailure = (error) =>
  error instanceof McpEventError
    ? error
    : new McpEventError(
        -32015,
        plain(error) && error.code === 'timeout' ? 'timeout' : 'callback_unreachable',
        'Callback verification failed.',
      );

/** @param {unknown} params */
export function listEvents(params) {
  if (!keys(params, ['cursor']) || params.cursor != null) invalid('invalid_cursor');
  return { events: [structuredClone(inboxReadyEvent)] };
}
