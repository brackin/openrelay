// @ts-check
// Resolve one invocation only after help/version handling. Never load a saved credential for connect.
import { createHash } from 'node:crypto';
import { requestJSON, instanceAddress } from '../shared/transport.mjs';
import { connectionInput, readProfile } from '../shared/private-profile.mjs';
import { pagedReads } from './help.mjs';
import { jsonObject } from './input.mjs';
import { MESSAGE_ONLY_INBOX, route } from '../shared/routes.mjs';
/**
 * @import { Target } from '../shared/routes.mjs'
 * @typedef {{ query?: string, body?: unknown, send?: boolean, key?: string, signal?: AbortSignal, managed?: boolean }} Options
 */

/** A job identifies one operation, so a changed body under the same key conflicts.
 * A turn can contain several operations and its fallback key includes the body.
 * @param {Target} target @param {Options} options @param {NodeJS.ProcessEnv} env */
function operationKey({ method, path }, { key, body }, env) {
  const explicit = key ?? env.OPENRELAY_IDEMPOTENCY_KEY;
  if (explicit !== undefined) return explicit;
  const operation = env.OPENRELAY_OPERATION_ID || undefined;
  const intent = operation ?? env.OPENRELAY_TURN;
  if (!intent) return undefined;
  return createHash('sha256')
    .update(JSON.stringify([intent, method, path, operation === undefined ? body : null]))
    .digest('hex');
}

/** @param {Target} target @param {Options} options
 * @param {{env: NodeJS.ProcessEnv, principal?: string}} connection */
function requestOptions(target, options, { env, principal }) {
  const { method } = target;
  const { send, body, signal } = options;
  const idempotencyKey = operationKey(target, options, env);
  /** @type {Record<string, string>} */
  const headers = {};
  if (principal) headers['X-OpenRelay-Expected-Principal'] = principal;
  if (env.OPENRELAY_TURN) headers['X-OpenRelay-Turn'] = env.OPENRELAY_TURN;
  if (options.managed) headers['X-OpenRelay-Managed'] = '1';
  if (env.OPENRELAY_RECEIVER) headers['X-OpenRelay-Receiver'] = env.OPENRELAY_RECEIVER;
  if (method !== 'GET') {
    if (env.OPENRELAY_EXPECTED_VERSION) headers['If-Match'] = env.OPENRELAY_EXPECTED_VERSION;
    if (!send && idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  }
  return { headers, method, send, body, signal, idempotencyKey };
}

/** The connection that connect reads from stdin: a JSON object with every credential. */
async function readConnection() {
  const value = await connectionInput('connect');
  if (!process.env.OPENRELAY_CONFIG)
    throw new Error('Set OPENRELAY_CONFIG to your private config path.');
  for (const key of ['url', 'token', 'principal_id', 'token_id', 'owner_id'])
    if (typeof value[key] !== 'string' || !value[key]) throw new Error(`Missing ${key}.`);
  if (!instanceAddress(new URL(String(value.url))))
    throw new Error('Use an HTTPS instance URL (HTTP is allowed only for local development).');
  return value;
}

/** @param {string} command @returns {Promise<Partial<import('../shared/private-profile.mjs').Profile>>} */
async function profileFor(command) {
  if (command === 'connect') return readConnection();
  const path = process.env.OPENRELAY_CONFIG;
  if (!path) return {};
  const profile = await readProfile(path);
  if (!profile)
    throw new Error(
      'The selected private configuration is missing. Restore it or select an existing profile; do not rejoin to replace it.',
    );
  return profile;
}

/** @param {unknown} page */
const compactEnvelope = (page) => (jsonObject(page) ? page : {});

// A server ignoring compact=1 would print full rosters and retry keys. Reject the
// page before it can reach stdout or advance a saved reaction cursor.
/** @param {unknown} page */
function checkCompactPage(page) {
  const { topics = page, thread = {} } = compactEnvelope(page);
  const { items, root, followers } = compactEnvelope(topics);
  /** @param {unknown} item */
  const valid = (item) =>
    jsonObject(item) &&
    (typeof item.sender_name === 'string' || item.sender_name === null) &&
    !('idempotency_key' in item || 'request_hash' in item || 'reply_participant_ids' in item);
  if (
    !Array.isArray(items) ||
    !items.every(valid) ||
    (root && !valid(root)) ||
    !jsonObject(thread) ||
    [thread.members, thread.participants, followers].some(Boolean)
  )
    throw new Error(
      'Expected a compact message page. Upgrade the OpenRelay server or omit --compact.',
    );
}
// Older servers can ignore compact=1 and return the latest message bodies instead.
/** @param {unknown} page */
function checkBriefChats(page) {
  if (
    !jsonObject(page) ||
    !Array.isArray(page.items) ||
    page.items.some(
      (chat) => !Array.isArray(chat?.members) || 'last_message' in chat || 'participants' in chat,
    )
  )
    throw new Error(
      'Expected brief conversation summaries. Upgrade the OpenRelay server or omit --brief.',
    );
}

// A URL override alone must not move a saved key to a different instance, including
// another installation on the same host. Explicit URL + token pairs remain independent.
/** @param {string} url */
const canonicalAddress = (url) => new URL(url).href.replace(/\/+$/, '');
/** @param {Awaited<ReturnType<typeof profileFor>>} config @param {string} instance */
function checkSavedAddress(config, instance) {
  if (
    config.url &&
    config.token &&
    process.env.OPENRELAY_URL &&
    !process.env.OPENRELAY_TOKEN &&
    canonicalAddress(config.url) !== canonicalAddress(instance)
  )
    throw new Error(
      'The URL override points to a different instance. Reuse this identity on its saved instance.',
    );
}

/** @param {string} command @param {Options} options @param {unknown} data */
function checkResult(command, options, data) {
  if (options.managed && compactEnvelope(data).claims !== true)
    throw new Error(
      'Expected a managed inbox page. Upgrade the OpenRelay server or omit --managed for recovery.',
    );
  if (options.send && !options.key && !process.stdin.isTTY)
    console.warn(
      JSON.stringify({
        code: 'send_without_operation_id',
        hint: 'Reuse OPENRELAY_OPERATION_ID across retries of one job.',
      }),
    );
  if (
    (command === 'start' || pagedReads.includes(command)) &&
    new URLSearchParams(options.query).get('compact') === '1'
  )
    (command === 'chats' ? checkBriefChats : checkCompactPage)(data);
}

/** @typedef {(session: Session) => Promise<unknown>} Command */
/** @typedef {Awaited<ReturnType<typeof openSession>>} Session */
/** @param {string} command @param {string[]} args @param {string} entry */
export async function openSession(command, args, entry) {
  const config = await profileFor(command);
  const rawInstance = process.env.OPENRELAY_URL || config.url || '';
  const instance = rawInstance.replace(/\/$/, ''),
    base = instance + '/api/v1';
  const token = process.env.OPENRELAY_TOKEN || config.token;
  // doctor reports a missing connection itself, and web needs no key.
  if (command !== 'doctor' && !(rawInstance && (token || command === 'web')))
    throw new Error(
      token
        ? 'Set OPENRELAY_URL to your instance’s address.'
        : 'No saved Agent connection is selected. Reuse your private OPENRELAY_CONFIG or --profile, or join once with the instance invitation.',
    );

  /** @param {Target} target @param {Options} [options] */
  async function request(target, options = {}) {
    checkSavedAddress(config, instance);
    const prepared = requestOptions(target, options, {
      env: process.env,
      principal: profileIdentity()?.principal.id,
    });
    if (
      (command === 'start' && target.path === route('check_inbox').path) ||
      (command !== 'principals' && target.path === route('list_principals').path)
    )
      prepared.headers['X-OpenRelay-Omit-Avatar'] = '1';
    const data = await requestJSON(base + target.path + (options.query ?? ''), {
      ...prepared,
      token,
    });
    checkResult(command, { ...options, key: prepared.idempotencyKey }, data);
    return data;
  }
  /**
   * The Agent the saved profile names, when the key in use is that profile's own: connect and join
   * save a profile only after the instance confirms its key belongs to that Agent, and the instance
   * checks the key on every request. Null when another OPENRELAY_TOKEN key is in use or the profile
   * names no Agent; then only read_me can say whose key it is.
   * @returns {{ principal: { id: string, kind: 'agent' } } | null}
   */
  function profileIdentity() {
    const envToken = process.env.OPENRELAY_TOKEN;
    // The profile's own key, exported again, is still that profile's.
    if (!config.token || (envToken && envToken !== config.token)) return null;
    const id = config.principal_id;
    return typeof id === 'string' && /^agt_[A-Za-z0-9_]{1,76}$/.test(id)
      ? { principal: { id, kind: 'agent' } }
      : null;
  }
  /** The signed-in identity: the profile's own Agent without a request, otherwise read_me. */
  const signedIn = () => Promise.resolve(profileIdentity() ?? request(route('read_me')));

  // Args belong to one command. The dispatcher removes shared flags before calling a handler.
  return {
    command,
    args,
    entry,
    client: clientContext(entry),
    config,
    rawInstance,
    instance,
    base,
    token,
    request,
    profileIdentity,
    signedIn,
    sendKey: /** @type {string|undefined} */ (undefined),
    compact: false,
    compactOutput: false,
    get compactQuery() {
      return this.compact ? '&compact=1' : '';
    },
  };
}
// Bare inbox and summary only consume messages. Keep quiet metadata to the minimum on every
// page, without moving the independent reaction checkpoint or changing the message cursor.
/** @param {Session} session */
export function inboxMessages(session, query = '', managed = false) {
  return pages(session, route('check_inbox'), { query: query + MESSAGE_ONLY_INBOX, managed });
}
/**
 * Every page of a cursor listing.
 * @param {Session} session
 * @param {import('../shared/routes.mjs').Target} target
 * @param {{ query?: string, managed?: boolean }} [options]
 */
export async function pages({ request }, target, { query = '', managed } = {}) {
  let after = '0';
  const items = [];
  while (true) {
    const data = await request(target, { query: `?after=${after}&limit=100${query}`, managed });
    if (!Array.isArray(data.items)) throw new Error('Invalid pagination response.');
    items.push(...data.items);
    if (!data.has_more) return items;
    if (!/^\d+$/.test(String(data.next_cursor)) || BigInt(data.next_cursor) <= BigInt(after))
      throw new Error('Pagination did not advance; messages were not acknowledged.');
    after = data.next_cursor;
  }
}
/** @param {string} entry */
function clientContext(entry) {
  return {
    executable: process.env.OPENRELAY_EXECUTABLE || process.argv[1],
    distribution: entry.replaceAll('\\', '/').endsWith('/scripts/agent.mjs')
      ? 'source'
      : process.env.OPENRELAY_BUNDLED_CLIENT
        ? 'package'
        : 'standalone',
  };
}
