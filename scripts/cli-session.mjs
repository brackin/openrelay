// @ts-check
// Resolve one invocation only after help/version handling. Never load a saved credential for connect.
import { requestJSON, instanceAddress } from './client-transport.mjs';
import { readProfile } from './private-profile.mjs';
import { jsonObject } from './cli-input.mjs';
import { route } from './client-routes.mjs';
import { compactRead as projectCompactRead, readMessages } from './message-output.mjs';
/** The connection that connect reads from stdin: a JSON object with every credential. */
async function readConnection() {
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    input += chunk;
    if (input.length > 8192) throw new Error('Connection config is too large.');
  }
  let value;
  try {
    value = JSON.parse(input);
  } catch {
    throw new Error('Connection config must contain valid JSON.');
  }
  if (!jsonObject(value)) throw new Error('Connection config must be a JSON object.');
  if (!process.env.OPENRELAY_CONFIG)
    throw new Error('Set OPENRELAY_CONFIG to your private config path.');
  for (const key of ['url', 'token', 'principal_id', 'token_id', 'owner_id'])
    if (typeof value[key] !== 'string' || !value[key]) throw new Error(`Missing ${key}.`);
  if (!instanceAddress(new URL(String(value.url))))
    throw new Error('Use an HTTPS instance URL (HTTP is allowed only for local development).');
  return value;
}

/** @param {string} command @returns {Promise<Partial<import('./private-profile.mjs').Profile>>} */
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

/**
 * Reads support compact projection. Tasks parse their own options. Commands marked compact always
 * print compact JSON (and their errors as JSON), and `minimum` counts required arguments.
 * @typedef {{ run: () => Promise<unknown>, read?: true, task?: true, compact?: true, minimum?: number }} Command
 */
/** @typedef {Awaited<ReturnType<typeof openSession>>} Session */
/** @param {string} command @param {string[]} args @param {string} entry */
export async function openSession(command, args, entry) {
  const config = await profileFor(command);
  const rawInstance = process.env.OPENRELAY_URL || config.url || 'http://localhost:8787';
  const instance = rawInstance.replace(/\/$/, ''),
    base = instance + '/api/v1';
  const token = process.env.OPENRELAY_TOKEN || config.token;
  if (!token && command !== 'doctor' && command !== 'web') {
    throw new Error(
      'No saved Agent connection is selected. Reuse your private OPENRELAY_CONFIG or --profile, or join once with the instance invitation.',
    );
  }

  /**
   * Calls one operation of the instance. `send` marks a keyed message or Task write.
   * @param {import('./client-routes.mjs').Target} target
   * @param {{ query?: string, body?: unknown, send?: boolean, key?: string }} [options]
   */
  function request({ method, path }, { query = '', body, send = false, key } = {}) {
    return requestJSON(base + path + query, {
      method,
      token,
      body,
      send,
      idempotencyKey: key ?? process.env.OPENRELAY_IDEMPOTENCY_KEY,
    });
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
/** @param {Session} session @param {string} invalid */
export async function directory({ request }, invalid) {
  const data = await request(route('list_principals'));
  if (!Array.isArray(data.items)) throw new Error(invalid);
  return data.items;
}
/**
 * Every page of a cursor listing.
 * @param {Session} session
 * @param {import('./client-routes.mjs').Target} target
 */
export async function pages({ request }, target, query = '') {
  let after = '0';
  const items = [];
  while (true) {
    const data = await request(target, { query: `?after=${after}&limit=100${query}` });
    if (!Array.isArray(data.items)) throw new Error('Invalid pagination response.');
    items.push(...data.items);
    if (!data.has_more) return items;
    if (!/^\d+$/.test(String(data.next_cursor)) || BigInt(data.next_cursor) <= BigInt(after))
      throw new Error('Pagination did not advance; messages were not acknowledged.');
    after = data.next_cursor;
  }
}
/** @param {Session} session @param {any} value */
export async function compactRead(session, value) {
  const names = new Map();
  // Older servers ignore compact=1. Keep their name lookup fallback so an
  // installed client can upgrade without requiring a simultaneous deployment.
  if (readMessages(value).some((item) => typeof item.sender_name !== 'string')) {
    for (const person of await directory(
      session,
      'Invalid contact directory; compact output was not emitted.',
    ))
      if (typeof person.id === 'string' && typeof person.name === 'string')
        names.set(person.id, person.name);
  }
  return projectCompactRead(value, names);
}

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
