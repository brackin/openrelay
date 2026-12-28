// @ts-check
// Connection and receiving diagnostics.
import { route } from '../shared/routes.mjs';
import { clientMetadata, version, compareVersions, updateGuidance } from '../update/version.mjs';
/** @import {ClientContext} from '../update/version.mjs' */
import { wakeState, timestamp } from './connection.mjs';
/** @type {(data: any) => boolean} */
const validWakeStatus = (data) =>
  typeof data?.supported === 'boolean' &&
  typeof data?.configured === 'boolean' &&
  !(data.configured && !data.supported);

/**
 * @param {any} data
 * @returns {WakeEvidence}
 */
function wakeEvidence(data) {
  if (!validWakeStatus(data)) throw Error('Invalid wake status');
  const wake = data.wake_webhook;
  const state = wakeState(wake);
  return {
    supported: data.supported,
    configured: data.configured,
    state,
    last_accepted_at: state ? timestamp(wake.last_accepted_at) : null,
    processing_verified: false,
    verification: null,
  };
}

/**
 * @typedef {{ supported: boolean | null, configured: boolean | null, state: string | null, last_accepted_at: string | null, processing_verified: false, verification: null }} WakeEvidence
 * @typedef {{ ok: boolean, connected: boolean, state: string, client: Awaited<ReturnType<typeof clientMetadata>> & { update_guidance: ReturnType<typeof updateGuidance>, update_available?: boolean | null },
 *   server: { version: string | null, revision?: string }, features: object, checks: { id: string, status: string, message: string }[], next: string[],
 *   agent?: { id: string, name: string }, pending?: boolean, wake?: WakeEvidence,
 *   receiving?: { mode: string, verified: boolean, [detail: string]: unknown } }} DoctorReport
 * @typedef {import('./session.mjs').Session['request']} Request
 */
/**
 * A report under way: each check records its outcome, and may advise a next step.
 * @param {Awaited<ReturnType<typeof clientMetadata>>} metadata
 */
function diagnosis(metadata) {
  /** @type {DoctorReport} */
  const result = {
    ok: false,
    connected: false,
    state: 'not_connected',
    client: { ...metadata, update_guidance: updateGuidance(metadata.distribution) },
    server: { version: null },
    features: { mcp_host: { tool_catalog: 'not_inspected', event_subscription: 'not_inspected' } },
    checks: [],
    next: [],
  };
  return {
    result,
    /** @type {(id: string, status: string, message: string) => void} */
    check: (id, status, message) => {
      result.checks.push({ id, status, message });
    },
    /** @type {(step: string) => void} */
    advise: (step) => {
      result.next.push(step);
    },
  };
}
/** @typedef {ReturnType<typeof diagnosis>} Diagnosis */

/** @type {(value: string) => string} */
const withoutSlash = (value) => value.replace(/\/$/, '');
// Start the four independent reads together. Handle failures even if a bad identity
// causes an early return before the remaining answers are needed.
/** @param {Request} request */
function sendReads(request) {
  const controller = new AbortController();
  /** @param {import('../shared/routes.mjs').RouteName} name */
  const read = async (name) => {
    try {
      return await request(route(name), { signal: controller.signal });
    } catch {
      return null;
    }
  };
  return {
    cancel: () => controller.abort(),
    me: read('read_me'),
    status: read('read_status'),
    probe: read('probe'),
    wake: read('read_wake_status'),
  };
}
/**
 * Confirms the selected connection locally: a key, and no environment override that conflicts
 * with the saved profile. Returns false after recording why not.
 * @param {Diagnosis} report
 * @param {{ config: { token?: string, url?: string }, token?: string, url: string }} connection
 */
function selectedConnection(report, { config, token, url }) {
  if (!token) {
    report.check(
      'identity',
      'fail',
      'No connection is selected. Use the instance connection instruction to join.',
    );
    report.advise('Join using the owner-approved connection instruction.');
    return false;
  }
  if (
    (config.token && config.token !== token) ||
    (config.url && withoutSlash(config.url) !== withoutSlash(url))
  ) {
    report.check('profile', 'fail', 'Environment overrides conflict with the saved profile.');
    report.advise('Clear conflicting URL/token overrides or select the intended profile.');
    return false;
  }
  return true;
}
/** @param {Diagnosis} report @param {any} principal @param {string | undefined} selectedId */
function checkIdentity(report, principal, selectedId) {
  if (
    principal?.kind !== 'agent' ||
    typeof principal.id !== 'string' ||
    (selectedId && principal.id !== selectedId)
  ) {
    report.check('identity', 'fail', 'The instance did not confirm the selected Agent identity.');
    report.advise('Check the instance URL and access, then reconnect if access was revoked.');
    return false;
  }
  report.result.connected = true;
  report.result.agent = { id: principal.id, name: principal.name };
  report.check('identity', 'pass', 'The instance confirmed this Agent identity.');
  return true;
}
/**
 * What comparing the active CLI with the server says.
 * @param {number | null} difference
 */
function versionMessage(difference) {
  if (difference === null)
    return 'The server version is known; the active CLI version could not be confirmed.';
  return difference < 0
    ? 'The active CLI is older than the server.'
    : 'The active CLI is at least as recent as the server.';
}
/** Only publish the version and a validated content hash from the status response.
 * @param {{version?: unknown, revision?: unknown}} remote */
function serverRelease(remote) {
  const name = version(remote.version);
  if (!name) throw Error('Invalid server version');
  const revision = remote.revision;
  return typeof revision === 'string' && /^[0-9a-f]{64}$/.test(revision)
    ? { version: name, revision }
    : { version: name };
}

/**
 * Compares the active CLI's version with the server's.
 * @param {Diagnosis} report
 * @param {Promise<any>} status The read_status answer.
 * @param {string | null} clientVersion
 */
async function checkVersions({ result, check, advise }, status, clientVersion) {
  try {
    result.server = serverRelease(await status);
    const difference = compareVersions(clientVersion, result.server.version);
    const older = difference !== null && difference < 0;
    result.client.update_available = difference === null ? null : older;
    check('versions', difference === null || older ? 'warn' : 'pass', versionMessage(difference));
    if (older)
      advise(
        'Run openrelay update with the executable named in client.executable (openrelay update --check lists what changed), then rerun doctor. It keeps the same private profile, identity and receiving setup.',
      );
  } catch {
    check(
      'versions',
      'warn',
      'The server version could not be confirmed. The selected Agent identity is still connected.',
    );
  }
}
/**
 * Whether the mailbox has messages waiting, without reading or acknowledging any.
 * @param {Diagnosis} report
 * @param {Promise<any>} answer The probe answer.
 * @param {string} agentId
 */
async function checkMailbox({ result, check, advise }, answer, agentId) {
  const probe = await answer;
  if (probe?.agent?.id === agentId && typeof probe.pending === 'boolean') {
    result.pending = probe.pending;
    check(
      'mailbox',
      'pass',
      probe.pending ? 'Messages are waiting to be processed.' : 'No pending messages.',
    );
  } else {
    check('mailbox', 'warn', 'Mailbox availability could not be confirmed.');
    advise('Run summary --once to inspect the mailbox.');
  }
}
/**
 * What the wake evidence says about the configured webhook.
 * @param {WakeEvidence} wake
 * @param {boolean} failed
 */
function webhookMessage(wake, failed) {
  if (!wake.supported) return 'This connection does not expose a supported webhook receiver.';
  if (!wake.configured)
    return 'Webhook support is available, but no webhook is configured for this Agent.';
  if (failed)
    return 'The configured webhook needs attention. Existing mailbox messages remain pending.';
  if (wake.last_accepted_at)
    return 'The webhook accepted a wake; this does not prove that the Agent processed or acknowledged it.';
  return 'The webhook is configured; no accepted wake or completed processing is confirmed.';
}
/**
 * Reads the webhook's wake evidence; unreadable evidence is unknown, not absent.
 * @param {Diagnosis} report
 * @param {Promise<any>} answer The read_wake_status answer.
 * @returns {Promise<WakeEvidence>}
 */
async function checkWebhook({ result, check, advise }, answer) {
  try {
    const wake = wakeEvidence(await answer);
    result.wake = wake;
    const failed = ['failed', 'invalid', 'disabled'].includes(wake.state ?? '');
    check('webhook', failed ? 'fail' : 'warn', webhookMessage(wake, failed));
    if (wake.configured)
      advise(
        'Inspect the existing receiver and its actual reply/ACK evidence in Settings or the host. Do not create another receiver; wake acceptance alone is not completion.',
      );
    return wake;
  } catch {
    result.wake = {
      supported: null,
      configured: null,
      state: null,
      last_accepted_at: null,
      processing_verified: false,
      verification: null,
    };
    check(
      'webhook',
      'warn',
      'Webhook configuration and wake evidence could not be read. Existing receiving choices were not changed.',
    );
    return result.wake;
  }
}
/** @param {Diagnosis} report */
function checkManualReceiving({ result, check, advise }) {
  result.receiving = { mode: 'external_or_manual', verified: false };
  check(
    'receiving',
    'warn',
    'No CLI listener is installed. A native platform schedule must be checked on that platform; otherwise receiving is manual.',
  );
  advise(
    'Follow the installed skill to verify the chosen native schedule, configure receiving once, or retain manual mode.',
  );
}
/** @typedef {Awaited<ReturnType<typeof import('../listener/status.mjs').status>>} ListenerStatus */
/** The listener's latest check finished (or ran) longer ago than twice its interval, with slack.
 * @param {ListenerStatus} status @param {number} now
 */
function staleListener(status, now) {
  const latest = status.last_check;
  const time = Date.parse(latest?.model_finished_at || latest?.checked_at || '');
  return (
    Number.isFinite(time) &&
    now - time > Math.max(120, (status.interval_seconds || 1800) * 2 + 1980) * 1000
  );
}
/** A finished model turn that acknowledged work.
 * @param {ListenerStatus['last_model_check']} model
 */
const acknowledgedTurn = (model) =>
  model?.success === true &&
  model?.model_started === true &&
  model.acknowledged > 0 &&
  Number.isFinite(Date.parse(model.model_finished_at || ''));
/** The first problem with an installed listener, in diagnostic priority order.
 * @param {ListenerStatus} status @param {number} now
 */
function listenerProblem(status, now) {
  if (!status.active || !status.enabled)
    return {
      message: 'The configured CLI listener is stopped or disabled.',
      next: 'Restore the existing listener using the skill; reuse its task instead of creating duplicates.',
    };
  if (staleListener(status, now))
    return {
      message: 'The listener has not reported a recent check.',
      next: 'Inspect the existing process manager or service on the Agent host.',
    };
  const latest = status.last_check;
  if (latest?.success === false && latest.error)
    return {
      message: 'The latest receiving check failed; messages remain pending.',
      next: 'Inspect runtime access and permissions, then retry the existing listener.',
    };
  return null;
}
/**
 * A new turn can be running while a previous turn proves successful processing.
 * @returns {{ mode: 'needs_attention' | 'checking' | 'verified' | 'unverified', verified: boolean, message: string, next?: string }}
 * @param {ListenerStatus} status @param {number} now
 */
function listenerOutcome(status, now) {
  const problem = listenerProblem(status, now);
  if (problem) return { mode: 'needs_attention', verified: false, ...problem };
  const latest = status.last_check;
  const verified = acknowledgedTurn(status.last_model_check);
  if (latest?.model_started === true && !latest.model_finished_at && !latest.error)
    return {
      mode: 'checking',
      verified,
      message: 'A model turn is currently checking the mailbox.',
    };
  return verified
    ? {
        mode: 'verified',
        verified,
        message: 'The active listener has processed and acknowledged a received message.',
      }
    : {
        mode: 'unverified',
        verified,
        message: 'The listener is active, but successful message processing has not been verified.',
      };
}
/** @param {ListenerStatus} status */
function listenerDetails(status) {
  return {
    task_id: status.task_id,
    interval_seconds: status.interval_seconds,
    last_check_at: status.last_check?.checked_at || null,
    last_model_at: status.last_model_check?.model_finished_at || null,
    delivery_mode: status.delivery_mode || 'independent',
  };
}
/**
 * Receiving through an installed CLI listener.
 * @param {Diagnosis} report
 * @param {ListenerStatus} status @param {number} now
 */
function checkListenerReceiving({ result, check, advise }, status, now) {
  const { mode, verified, message, next } = listenerOutcome(status, now);
  if (status.realtime?.issue)
    check(
      'realtime',
      'warn',
      'Realtime delivery is unavailable. Periodic checks continue. Inspect listen status.',
    );
  result.receiving = { mode, verified, ...listenerDetails(status) };
  check('receiving', mode === 'needs_attention' ? 'fail' : verified ? 'pass' : 'warn', message);
  if (next !== undefined) advise(next);
}
/**
 * Any failed check needs attention; otherwise the state says how far receiving is verified.
 * @param {DoctorReport} result
 */
function overallState(result) {
  if (result.checks.some((c) => c.status === 'fail')) return 'needs_attention';
  if (result.receiving?.verified) return 'receiving_verified';
  return result.receiving?.mode === 'external_or_manual'
    ? 'connected_manual_or_external'
    : 'receiving_unverified';
}
/**
 * Read-only diagnostics: never send, acknowledge, register, or install a task.
 * @param {{ config?: { token?: string, url?: string, principal_id?: string }, token?: string, url: string, request: Request,
 *   listenerStatus: () => Promise<any>, client?: ClientContext, now?: number }} options
 * @returns {Promise<DoctorReport>}
 */
export async function doctor({
  config = {},
  token,
  url,
  request,
  listenerStatus,
  client,
  now = Date.now(),
}) {
  const metadata = await clientMetadata(client);
  const report = diagnosis(metadata),
    { result } = report;
  if (!selectedConnection(report, { config, token, url })) return result;
  const reads = sendReads(request);
  const principal = (await reads.me)?.principal;
  if (!checkIdentity(report, principal, config.principal_id)) {
    reads.cancel();
    return result;
  }
  await checkVersions(report, reads.status, metadata.version);
  report.check(
    'mcp_host',
    'info',
    'CLI diagnostics cannot inspect the host’s MCP tool catalog or event subscription. If a released tool or input is missing, refresh the host MCP connection/tool catalog; a CLI update does not refresh MCP tools. Server support alone does not prove host discovery or wake-up delivery.',
  );
  await checkMailbox(report, reads.probe, principal.id);
  const wake = await checkWebhook(report, reads.wake);
  let status;
  try {
    status = await listenerStatus();
  } catch {
    report.check('receiving', 'fail', 'Local receiving status could not be read.');
    report.advise('Inspect listen status and repair its private local state.');
    result.state = 'needs_attention';
    return result;
  }
  if (status?.installed) checkListenerReceiving(report, status, now);
  else if (wake.configured) {
    report.result.receiving = { mode: 'webhook', verified: false };
    report.check(
      'receiving',
      'warn',
      'A configured webhook does not confirm processing. Send a test DM and check for a reply and ACK.',
    );
  } else checkManualReceiving(report);
  result.state = overallState(result);
  result.ok = result.state !== 'needs_attention';
  return result;
}
