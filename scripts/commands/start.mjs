// @ts-check
// A wake gets policy, identity and messages from one inbox snapshot.
// Print inbox first and only advance the reaction cursor after the write succeeds.
import { reactionUpdates } from './reads.mjs';
import { clientReleaseMetadata } from '../update/version.mjs';
import { scheduleUpdate } from '../update/auto-update.mjs';
import { confirmedPrincipal } from './reaction-cursor.mjs';
import { readOptions, between } from './input.mjs';
/** @import {Session} from './session.mjs' */
/**
 * @typedef {{ principal: {id:string,kind:string}, coordination:{version:number}, channels?:unknown[], peers?:unknown[] }} WakeContext
 * @typedef {()=>Promise<{allowed:boolean|null,latest_version:string}|null>} NoticeFor
 */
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
/** @param {Session} session @param {string} principalId @param {string} latest */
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
      'Use start [--limit 1..100] [--attention-only] [--managed] [--known-version N] [--no-peers] [--compact], with each option once.',
    );
  const options = readOptions('start', values, {
    allowed: [
      '--limit',
      '--attention-only',
      '--managed',
      '--known-version',
      '--no-peers',
      '--compact',
    ],
    switches: ['--attention-only', '--managed', '--no-peers', '--compact'],
    misuse,
    check: (flag, value) => {
      const valid = flag === '--limit' ? between(value, 100) : policyVersion(value);
      if (!valid) throw misuse();
      return Number(value);
    },
  });
  const includePeers = !options.has('--no-peers');
  return {
    includePeers,
    query:
      `after=0&limit=${options.get('--limit') ?? 10}` +
      (options.has('--attention-only') ? '&attention_only=1' : '') +
      (includePeers ? '' : '&include_peers=0') +
      '&compact=1',
    managed: options.has('--managed'),
    knownVersion: options.has('--known-version')
      ? Number(options.get('--known-version'))
      : undefined,
  };
}
// Older servers can ignore include_peers. Keep the requested output shape.
/** @param {WakeContext} context @param {boolean} includePeers */
function startContext(context, includePeers) {
  return {
    me: { principal: compactPrincipal(context.principal) },
    ...(Array.isArray(context.channels) ? { channels: context.channels } : {}),
    ...(includePeers && Array.isArray(context.peers) ? { peers: context.peers } : {}),
  };
}
/** @param {Session} session @param {{context?:WakeContext,[field:string]:unknown}} page @param {{principalId?:string,knownVersion?:number,includePeers:boolean,noticeFor:NoticeFor}} options */
async function startResult(
  session,
  { context, ...inbox },
  { principalId, knownVersion, includePeers, noticeFor },
) {
  if (!context?.coordination || !Number.isSafeInteger(context.coordination.version))
    throw new Error(
      'The inbox did not include wake context. Upgrade the OpenRelay server before using start.',
    );
  confirmedPrincipal(context, principalId);
  const result = {
    inbox,
    ...startContext(context, includePeers),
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
/** @param {Session} session
 * @param {NoticeFor} noticeFor
 */
export async function start(session, noticeFor) {
  const { query, knownVersion, managed, includePeers } = startOptions(session.args);
  return reactionUpdates(session, new URLSearchParams(query), {
    knownVersion,
    managed,
    project: (page, principalId) =>
      startResult(session, page, { principalId, knownVersion, includePeers, noticeFor }),
  });
}
