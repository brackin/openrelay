// @ts-check
// A wake reads one inbox page. Older servers need separate identity and policy reads.
// Print inbox first and only advance the reaction cursor after the write succeeds.
import { route } from './client-routes.mjs';
import { clientReleaseMetadata } from './client-version.mjs';
import { scheduleUpdate } from './client-auto-update.mjs';
import { confirmedPrincipal, emitReactionUpdates } from './reaction-cursor.mjs';
import { readOptions, between } from './cli-input.mjs';
import { compactRead } from './cli-session.mjs';
/** @typedef {import('./cli-session.mjs').Session} Session */
/**
 * Include client metadata and omit the full policy only when the caller already has it.
 * @param {Session} session @param {any} policy @param {number} [knownVersion]
 */
export async function withClient(session, policy, knownVersion) {
  const client = await clientReleaseMetadata(session.client, policy.release?.latest_cli_version);
  if (knownVersion === undefined || knownVersion !== policy.version) return { ...policy, client };
  const { instructions: _text, hash: _hash, ...check } = policy;
  return { ...check, client };
}
/**
 * A principal as me --compact prints it.
 * @param {Record<string, unknown>} principal
 */
export function compactPrincipal({ created_at: _created, avatar: _avatar, ...principal }) {
  return principal;
}
// Keep the exact executable and profile. The child revalidates the agent, release
// and workspace switch before downloading any files from the saved instance.
function scheduleAgentUpdate({ config, profileIdentity, instance, entry }, principalId, latest) {
  if (
    !latest ||
    !principalId ||
    principalId !== profileIdentity()?.principal.id ||
    config.url?.replace(/\/+$/, '') !== instance
  )
    return false;
  return scheduleUpdate(entry, latest, {
    url: instance,
    principal_id: principalId,
  });
}
/**
 * start's inbox query, as inbox --page --limit N --compact [--attention-only] sends it, and the
 * policy version the caller already has loaded.
 * @param {string[]} values
 */
function startOptions(values) {
  const misuse = () =>
    new Error(
      'Use start [--limit 1..100] [--attention-only] [--known-version N] [--compact], with each option once.',
    );
  const options = readOptions('start', values, {
    allowed: ['--limit', '--attention-only', '--known-version', '--compact'],
    switches: ['--attention-only', '--compact'],
    misuse,
    check: (flag, value) => {
      const valid =
        flag === '--limit'
          ? between(value, 100)
          : /^[1-9]\d*$/.test(value ?? '') && Number.isSafeInteger(Number(value));
      if (!valid) throw misuse();
      return Number(value);
    },
  });
  return {
    query:
      `after=0&limit=${options.get('--limit') ?? 10}` +
      (options.has('--attention-only') ? '&attention_only=1' : '') +
      '&compact=1',
    knownVersion: options.get('--known-version'),
  };
}
/** @type {(promise: Promise<any>) => Promise<{ value?: any, error?: unknown }>} */
const settle = (promise) =>
  promise.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
/** @type {(result: { value?: any, error?: unknown }) => any} */
const valueOf = (result) => {
  if ('error' in result) throw result.error;
  return result.value;
};

/** @param {Session} session */
function readContext({ request }, knownVersion) {
  return Promise.all([
    settle(request(route('read_me'))),
    // A held version gets the check, or only the sections changed since it.
    settle(
      request(route('read_coordination'), {
        query: knownVersion === undefined ? '' : '?since=' + knownVersion,
      }),
    ),
  ]);
}
async function startResult(session, { me, policy, page, knownVersion }, noticeFor) {
  const result = {
    inbox: await compactRead(session, page),
    me: { principal: compactPrincipal(me.principal) },
    coordination: await withClient(session, policy, knownVersion),
  };
  const notice = await noticeFor();
  if (
    notice?.allowed &&
    me.principal.kind === 'agent' &&
    scheduleAgentUpdate(session, me.principal.id, notice.latest_version)
  ) {
    delete result.coordination.client.update_guidance;
    return {
      ...result,
      client_update: { status: 'scheduled', latest_version: notice.latest_version },
    };
  }
  return notice ? { ...result, client_update: notice } : result;
}
/** @param {Session} session */
export async function start(session, noticeFor) {
  const { request, profileIdentity, signedIn, base, config, args } = session;
  const { query, knownVersion } = startOptions(args);
  const reads = profileIdentity() ? null : readContext(session, knownVersion);
  const parameters = new URLSearchParams(query);
  /** @type {any} */
  let me;
  /** @type {any} */
  let policy;
  return emitReactionUpdates({
    instance: base,
    expectedPrincipalId: config.principal_id,
    // A profile's own key names its Agent; any other key's Agent is confirmed before the inbox read.
    identity: reads ? async () => valueOf((await reads)[0]) : signedIn,
    inbox: true,
    compact: true,
    load: async (after) => {
      if (after !== undefined) parameters.set('reaction_after', after);
      if (!reads) {
        parameters.set('include_context', '1');
        if (knownVersion !== undefined) parameters.set('since', String(knownVersion));
      }
      const page = await settle(request(route('check_inbox'), { query: '?' + parameters }));
      // Older instances ignore include_context. Recover only the missing reads, never the page.
      const context = reads ? undefined : page.value?.context;
      if (context === undefined) {
        const [identity, coordination] = await (reads ?? readContext(session, knownVersion));
        me = valueOf(identity);
        confirmedPrincipal(me, config.principal_id);
        policy = valueOf(coordination);
      } else {
        confirmedPrincipal(context, config.principal_id);
        me = context;
        policy = context.coordination;
      }
      const { context: _context, ...inbox } = valueOf(page);
      return inbox;
    },

    project: (page) => startResult(session, { me, policy, page, knownVersion }, noticeFor),
  });
}
