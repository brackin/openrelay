// @ts-check
// A wake gets policy, identity and messages from one inbox snapshot.
// Print inbox first and only advance the reaction cursor after the write succeeds.
import { reactionUpdates } from './reads.mjs';
import { clientReleaseMetadata } from '../update/version.mjs';
import { scheduleUpdate } from '../update/auto-update.mjs';
import { confirmedPrincipal } from './reaction-cursor.mjs';
import { attemptId, recordId, readOptions, between } from './input.mjs';
import { route } from '../shared/routes.mjs';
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

// An older server may ignore wake_for and still reserve the delivery. Never
// repeat that claim or expose an input that does not match the saved hint.
function uncertainWake() {
  return Object.assign(
    new Error(
      'Relay may have claimed this delivery without returning a matching wake. Do not start work or send another claim. Reconcile the original attempt.',
    ),
    { code: 'wake_unconfirmed' },
  );
}
/** @param {any} wake @param {string} agent @param {string} message */
function matchesWake(wake, agent, message) {
  return (
    wake?.agent?.id === agent &&
    wake.message?.id === message &&
    Number.isSafeInteger(wake.coordination?.version) &&
    typeof wake.coordination.instructions === 'string' &&
    wake.coordination.instructions.length > 0
  );
}
/** @param {any} result @param {string} agent @param {string} message */
function checkedWake(result, agent, message) {
  if (!Array.isArray(result?.items) || result.items.length !== 1) throw uncertainWake();
  const [item] = result.items;
  if (item?.message_id !== message || typeof item.state !== 'string') throw uncertainWake();
  if (item.state === 'claimed') {
    if (!matchesWake(result.wake, agent, message)) throw uncertainWake();
  } else if (result.wake != null) throw uncertainWake();
  return result;
}
/** @param {Session} session */
export async function claimWake({ args, request, profileIdentity }) {
  const [message, attempt, flag, agent] = args;
  if (
    args.length !== 4 ||
    flag !== '--wake-for' ||
    !recordId(message) ||
    message.startsWith('--') ||
    !attemptId(attempt) ||
    !/^agt_[A-Za-z0-9_]{1,76}$/.test(agent)
  )
    throw new Error('Use claim MESSAGE_ID ATTEMPT_UUID --wake-for AGENT_ID.');
  const expected = profileIdentity()?.principal.id;
  if (expected && expected !== agent)
    throw new Error('The saved profile does not match the --wake-for agent ID.');
  const result = await request(route('claim_delivery'), {
    body: {
      action: 'claim',
      attempt,
      wake_for: agent,
      messages: [{ message_id: message, revision: 0 }],
    },
  }).catch((error) => {
    if (error.status >= 400 && error.status < 500) throw error;
    throw uncertainWake();
  });
  return checkedWake(result, agent, message);
}
