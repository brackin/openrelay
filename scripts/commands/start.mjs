// @ts-check
// A wake gets policy, identity and messages from one inbox snapshot.
// Print inbox first and only advance the reaction cursor after the write succeeds.
import { route } from '../shared/routes.mjs';
import { clientReleaseMetadata } from '../update/version.mjs';
import { scheduleUpdate } from '../update/auto-update.mjs';
import { confirmedPrincipal, emitReactionUpdates } from './reaction-cursor.mjs';
import { readOptions, between } from './input.mjs';
/** @typedef {import('./session.mjs').Session} Session */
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
/** @param {string | undefined} value */
export const policyVersion = (value) =>
  /^[1-9]\d{0,15}$/.test(value ?? '') && Number.isSafeInteger(Number(value));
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
      const valid = flag === '--limit' ? between(value, 100) : policyVersion(value);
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
function startContext(context) {
  return {
    me: { principal: compactPrincipal(context.principal) },
    ...(Array.isArray(context.channels) ? { channels: context.channels } : {}),
    ...(Array.isArray(context.peers) ? { peers: context.peers } : {}),
  };
}
async function startResult(
  session,
  { context, ...inbox },
  { principalId, knownVersion, noticeFor },
) {
  if (!context?.coordination || !Number.isSafeInteger(context.coordination.version))
    throw new Error(
      'The inbox did not include wake context. Upgrade the OpenRelay server before using start.',
    );
  confirmedPrincipal(context, principalId);
  const result = {
    inbox,
    ...startContext(context),
    coordination: await withClient(session, context.coordination, knownVersion),
  };
  const notice = await noticeFor();
  if (
    notice?.allowed &&
    context.principal.kind === 'agent' &&
    scheduleAgentUpdate(session, context.principal.id, notice.latest_version)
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
  const { request, signedIn, base, config, args } = session;
  const { query, knownVersion } = startOptions(args);
  return emitReactionUpdates({
    instance: base,
    expectedPrincipalId: config.principal_id,
    // An override key must identify itself before we open its cursor or read mail.
    identity: signedIn,
    inbox: true,
    compact: true,
    load: (after) => {
      const parameters = new URLSearchParams(query);
      if (after !== undefined) parameters.set('reaction_after', after);
      parameters.set('include_context', '1');
      if (knownVersion !== undefined) parameters.set('since', String(knownVersion));
      return request(route('check_inbox'), { query: '?' + parameters });
    },
    project: (page, principalId) =>
      startResult(session, page, { principalId, knownVersion, noticeFor }),
  });
}
