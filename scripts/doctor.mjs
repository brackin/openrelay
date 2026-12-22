// @ts-check
// Connection and receiving diagnostics.
import { route } from './client-routes.mjs';
import { clientMetadata, version, compareVersions, updateGuidance } from './client-version.mjs';
/** @import {ClientContext} from './client-version.mjs' */
import { wakeVerification, wakeState, timestamp } from './cli-connection.mjs';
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
  // Diagnostics may name the test message but must omit its conversation.
  const proof = wakeVerification(data.verification);
  const verification = proof && {
    state: proof.state,
    message_id: proof.message_id,
    created_at: proof.created_at,
    reply_at: proof.reply_at,
    acked_at: proof.acked_at,
  };
  return {
    supported: data.supported,
    configured: data.configured,
    state,
    last_accepted_at: state ? timestamp(wake.last_accepted_at) : null,
    processing_verified: data.configured && proof?.state === 'verified',
    verification,
  };
}

/**
 * @typedef {{ supported: boolean | null, configured: boolean | null, state: string | null, last_accepted_at: string | null, processing_verified: boolean, verification: object | null }} WakeEvidence
 * @typedef {{ ok: boolean, connected: boolean, state: string, client: Awaited<ReturnType<typeof clientMetadata>> & { update_guidance: ReturnType<typeof updateGuidance>, update_available?: boolean | null },
 *   server: { version: string | null }, features: object, checks: { id: string, status: string, message: string }[], next: string[],
 *   agent?: { id: string, name: string }, pending?: boolean, wake?: WakeEvidence, scheduled_messages?: { queued: number, failed: number },
 *   receiving?: { mode: string, verified: boolean, [detail: string]: unknown } }} DoctorReport
 * @typedef {(target: import('./client-routes.mjs').Target) => Promise<any>} Request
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
/**
 * Sends doctor's four reads together: none needs another's answer, so they cost one round trip
 * instead of four. The checks still read the answers one by one in their usual order, so the
 * report is the same. An answer doctor no longer needs (the identity was not confirmed) is
 * discarded, and its failure is handled rather than left unhandled.
 * @param {Request} request
 */
function sendReads(request) {
  /** @param {import('./client-routes.mjs').RouteName} name */
  const read = (name) => {
    // A request that throws at once still becomes a rejected, handled answer.
    const pending = (async () => request(route(name)))();
    pending.catch(() => {});
    return pending;
  };
  return {
    me: read('read_me'),
    status: read('read_status'),
    probe: read('probe'),
    wake: read('read_wake_status'),
  };
}
/** @typedef {ReturnType<typeof sendReads>} Reads */
/**
 * The Agent the instance confirms for the selected key, if it is the profile's.
 * @param {Promise<any>} me The read_me answer.
 * @param {{ principal_id?: string }} config
 */
async function confirmedAgent(me, config) {
  try {
    const principal = (await me).principal;
    if (
      !principal ||
      typeof principal.id !== 'string' ||
      principal.kind !== 'agent' ||
      (config.principal_id && principal.id !== config.principal_id)
    )
      return undefined;
    return principal;
  } catch {
    return undefined;
  }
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
/**
 * The Agent the instance confirms for the selected key, or nothing after recording why not.
 * @param {Diagnosis} report
 * @param {Promise<any>} me The read_me answer.
 * @param {{ principal_id?: string }} config
 */
async function connectedAgent(report, me, config) {
  const principal = await confirmedAgent(me, config);
  if (principal === undefined) {
    report.check('identity', 'fail', 'The instance did not confirm the selected Agent identity.');
    report.advise('Check the instance URL and access, then reconnect if access was revoked.');
  }
  return principal;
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
/**
 * Compares the active CLI's version with the server's.
 * @param {Diagnosis} report
 * @param {Promise<any>} status The read_status answer.
 * @param {string | null} clientVersion
 */
async function checkVersions({ result, check, advise }, status, clientVersion) {
  try {
    const remote = await status,
      serverVersion = version(remote?.version);
    if (!serverVersion) throw Error('Invalid server version');
    result.server.version = serverVersion;
    const difference = compareVersions(clientVersion, serverVersion);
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
  try {
    const probe = await answer;
    if (probe.agent?.id !== agentId || typeof probe.pending !== 'boolean')
      throw new Error('Invalid probe');
    result.pending = probe.pending;
    check(
      'mailbox',
      'pass',
      probe.pending ? 'Messages are waiting to be processed.' : 'No pending messages.',
    );
  } catch {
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
  if (wake.processing_verified)
    return 'The configured webhook has a recorded test reply and delivery ACK.';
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
    check(
      'webhook',
      failed ? 'fail' : wake.processing_verified ? 'pass' : 'warn',
      webhookMessage(wake, failed),
    );
    if (wake.configured && !wake.processing_verified)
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
/**
 * Scheduled messages queued for delivery, and those that failed.
 * @param {Diagnosis} report
 */
function checkScheduled({ result, check, advise }, status) {
  const queued = status?.queued || 0,
    failed = status?.failed_queued || 0;
  result.scheduled_messages = { queued, failed };
  if (!failed) return;
  check(
    'scheduled_messages',
    'fail',
    'Scheduled messages have failed deliveries retained for retry.',
  );
  advise('Inspect schedule list and retry delivery after fixing access.');
}
/**
 * Receiving through a configured webhook, without a local listener: verified by a healthy
 * webhook's recorded processing.
 * @param {Diagnosis} report
 * @param {WakeEvidence} wake
 */
function checkWebhookReceiving({ result, check }, wake) {
  const healthy = ['ready', 'queued', 'sending', 'retrying', 'accepted', 'idle'].includes(
    wake.state ?? '',
  );
  const verified = healthy && wake.processing_verified;
  result.receiving = { mode: 'webhook', verified };
  check(
    'receiving',
    verified ? 'pass' : 'warn',
    verified
      ? 'The configured webhook has recorded processing and ACK evidence.'
      : 'The configured webhook has not supplied processing and ACK evidence; no local CLI listener is installed.',
  );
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
/** The listener's latest check finished (or ran) longer ago than twice its interval, with slack. */
function staleListener(status, now) {
  const latest = status.last_check;
  const time = Date.parse(latest?.model_finished_at || latest?.checked_at || '');
  return (
    Number.isFinite(time) &&
    now - time > Math.max(120, (status.interval_seconds || 1800) * 2 + 1980) * 1000
  );
}
/** A session wake that was processed and acknowledged work. */
const acknowledgedWake = (wake) =>
  Number.isFinite(Date.parse(wake?.processed_at || '')) && wake.acknowledged > 0;
/** A finished model turn that acknowledged work. */
const acknowledgedTurn = (model) =>
  model?.success === true &&
  model?.model_started === true &&
  model.acknowledged > 0 &&
  Number.isFinite(Date.parse(model.model_finished_at || ''));
/** When the listener last processed work: a session's wake, or a model turn's end. */
const lastProcessedAt = (status) =>
  (status.delivery_mode === 'session'
    ? status.last_wake_check?.processed_at
    : status.last_model_check?.model_finished_at) || null;
/** An installed listener's health from its latest check. */
function listenerHealth(status, now) {
  const latest = status.last_check;
  return {
    active: Boolean(status.active && status.enabled),
    stale: staleListener(status, now),
    failedCheck: latest?.success === false && Boolean(latest.error),
    running: latest?.model_started === true && !latest.model_finished_at && !latest.error,
    verified:
      status.delivery_mode === 'session'
        ? acknowledgedWake(status.last_wake_check)
        : acknowledgedTurn(status.last_model_check),
    session: status.delivery_mode === 'session',
  };
}
/** @typedef {ReturnType<typeof listenerHealth>} ListenerHealth */
/** @param {ListenerHealth} health */
function listenerMode({ active, stale, failedCheck, running, verified }) {
  if (!active || stale || failedCheck) return 'needs_attention';
  if (running) return 'checking';
  return verified ? 'verified' : 'unverified';
}
/**
 * What a healthy listener's latest check says.
 * @param {ListenerHealth} health
 */
function listenerMessage({ running, verified, session }) {
  if (running) return 'A model turn is currently checking the mailbox.';
  if (verified)
    return session
      ? 'The bound session has acknowledged work after a wake.'
      : 'The active listener has processed and acknowledged a received message.';
  return session
    ? 'Session wake is configured; successful processing has not yet been observed.'
    : 'The listener is active, but successful message processing has not been verified.';
}
/**
 * The receiving check for an installed listener, and its next step when it fails.
 * @param {ListenerHealth} health
 * @returns {{ status: string, message: string, next?: string }}
 */
function listenerOutcome(health) {
  if (!health.active)
    return {
      status: 'fail',
      message: 'The configured CLI listener is stopped or disabled.',
      next: 'Restore the existing listener using the skill; reuse its task instead of creating duplicates.',
    };
  if (health.stale)
    return {
      status: 'fail',
      message: 'The listener has not reported a recent check.',
      next: 'Inspect the existing process manager or service on the Agent host.',
    };
  if (health.failedCheck)
    return {
      status: 'fail',
      message: 'The latest receiving check failed; messages remain pending.',
      next: 'Inspect runtime access and permissions, then retry the existing listener.',
    };
  return { status: health.verified ? 'pass' : 'warn', message: listenerMessage(health) };
}
/**
 * Receiving through an installed CLI listener.
 * @param {Diagnosis} report
 */
function checkListenerReceiving({ result, check, advise }, status, now) {
  const health = listenerHealth(status, now),
    latest = status.last_check;
  result.receiving = {
    mode: listenerMode(health),
    verified: health.active && !health.stale && !health.failedCheck && health.verified,
    task_id: status.task_id,
    interval_seconds: status.interval_seconds,
    last_check_at: latest?.checked_at || null,
    last_model_at: lastProcessedAt(status),
    delivery_mode: status.delivery_mode || 'independent',
    last_wake_submitted: latest?.wake_submitted || false,
  };
  const outcome = listenerOutcome(health);
  check('receiving', outcome.status, outcome.message);
  if (outcome.next !== undefined) advise(outcome.next);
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
  client = {},
  now = Date.now(),
}) {
  const metadata = await clientMetadata(client);
  const report = diagnosis(metadata),
    { result } = report;
  if (!selectedConnection(report, { config, token, url })) return result;
  const reads = sendReads(request);
  const principal = await connectedAgent(report, reads.me, config);
  if (principal === undefined) return result;
  result.connected = true;
  result.agent = { id: principal.id, name: principal.name };
  result.state = 'connected';
  report.check('identity', 'pass', 'The instance confirmed this Agent identity.');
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
  checkScheduled(report, status);
  if (status?.installed) checkListenerReceiving(report, status, now);
  else if (wake.configured) checkWebhookReceiving(report, wake);
  else checkManualReceiving(report);
  result.state = overallState(result);
  result.ok = !result.checks.some((c) => c.status === 'fail');
  return result;
}
