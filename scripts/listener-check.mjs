// @ts-check
// listen run: one mailbox check. The order is part of the contract:
//   1. flush due scheduled messages under outbox-lock.json (a failure is recorded and thrown);
//   2. a native recipe's check is forwarded to the watch process's resident runtime when one
//      answers, and ends there;
//   3. under lock.json: observe the mailbox, drain it by delivery mode (listener-drains.mjs),
//      then commit probe.json (membership is committed only after successful processing),
//      last-model.json when a model turn started, and status.json; candidate-summary.json is
//      always removed. A failure is recorded in status.json and thrown.
import { rm, copyFile } from 'node:fs/promises';
import { forwardCheck } from './listener-process.mjs';
import { writeState as privateWrite } from './private-state.mjs';
import { readJSON, locked, call, probeMailbox, recordFailure } from './listener-context.mjs';
import { flush, queue, waiting } from './listener-outbox.mjs';
import { validateInputProtocol } from './listener-recipes.mjs';
import { drains } from './listener-drains.mjs';

/** @typedef {import('./listener-context.mjs').ListenerContext} ListenerContext */
/** @typedef {import('./listener-context.mjs').RunnerRecipe} RunnerRecipe */
/**
 * What a check observed. A probe reports only whether attention mail is pending and the
 * membership cursor (committed after successful processing); an instance without the probe
 * route answers with a full summary instead.
 * @typedef {{ url: string, principal_id: string, membership_cursor: string }} ProbeCursor
 * @typedef {{ kind: 'probe', pending: boolean, changed: boolean, next: ProbeCursor }
 *   | { kind: 'summary', pending: boolean, changed: boolean, summary: { pending_count: number, new_chats: { id: string }[], summary_state?: { persisted: boolean } } }} Mailbox
 */
/**
 * The result of one `listen run` check.
 * @typedef {import('./listener-context.mjs').SkippedCheck} SkippedCheck
 * @typedef {{ forwarded: true, awaiting_processing: true }} ForwardedCheck
 * @typedef {{ principal_id: string, url: string, checked_at: string, success: boolean, pending_count: number, pending_count_is_lower_bound: boolean,
 *   new_chats: number, new_chats_is_lower_bound: boolean, membership_changed: boolean, scheduled_deliveries: number, failed_deliveries: number,
 *   model_started: boolean, model_finished_at?: string, acknowledged?: number, pending_after?: number | boolean,
 *   wake_submitted?: true, wake_suppressed?: true, wake_transport?: string, awaiting_processing?: true, [native: string]: unknown }} CompletedCheck
 * @typedef {SkippedCheck | ForwardedCheck | CompletedCheck} CheckResult
 */
/**
 * The check's summary files: the working candidate and the cache it replaces on success.
 * @typedef {{ candidate: string, cache: string }} SummaryFiles
 */

/**
 * The summary fallback, only for an instance without the probe route (never for authorization
 * or transport errors). It works on a copy of the cached summary state.
 * @param {ListenerContext} ctx
 * @param {SummaryFiles} files
 * @returns {Promise<Mailbox>}
 */
async function summaryMailbox(ctx, { candidate, cache }) {
  await rm(candidate, { force: true });
  await copyFile(cache, candidate).catch((e) => {
    if (e.code !== 'ENOENT') throw e;
  });
  const summary = await call(ctx, ['summary', '--once', '--attention-only'], {
    OPENRELAY_SUMMARY_STATE: candidate,
  });
  if (summary.agent?.id !== ctx.identity.principal_id)
    throw new Error('Connection key does not match the saved profile identity.');
  return {
    kind: 'summary',
    summary,
    pending: summary.pending_count > 0,
    changed: summary.new_chats.length > 0,
  };
}
/**
 * Whether membership changed since the committed cursor. A brand-new, empty mailbox does not
 * need a model turn.
 * @param {ProbeCursor | null} previous
 * @param {ProbeCursor} next
 */
const membershipChanged = (previous, next) =>
  (previous?.url !== next.url ||
    previous?.principal_id !== next.principal_id ||
    previous?.membership_cursor !== next.membership_cursor) &&
  Boolean(previous || next.membership_cursor !== '0');
/**
 * @param {ListenerContext} ctx
 * @param {boolean} native
 * @param {SummaryFiles & { probe: string }} files
 * @returns {Promise<Mailbox>}
 */
async function observe(ctx, native, files) {
  const answer = await probeMailbox(ctx, native);
  if (answer.supported === false) return summaryMailbox(ctx, files);
  if (answer.agent?.id !== ctx.identity.principal_id)
    throw new Error('Connection key does not match the saved profile identity.');
  if (typeof answer.pending !== 'boolean' || typeof answer.membership_cursor !== 'string')
    throw new Error('Invalid mailbox probe response.');
  const previous = await readJSON(files.probe, null).catch(() => null);
  /** @type {ProbeCursor} */
  const next = {
    url: ctx.identity.url,
    principal_id: ctx.identity.principal_id,
    membership_cursor: answer.membership_cursor,
  };
  return {
    kind: 'probe',
    next,
    pending: answer.pending,
    changed: membershipChanged(previous, next),
  };
}
/**
 * The check's starting state, before any model turn.
 * @param {ListenerContext} ctx
 * @param {Mailbox} mailbox
 * @param {{ checkedAt: string, delivered: number }} run
 * @returns {Promise<CompletedCheck>}
 */
async function startingState(ctx, mailbox, { checkedAt, delivered }) {
  const summary = mailbox.kind === 'summary' ? mailbox.summary : null,
    { pending, changed } = mailbox;
  return {
    principal_id: ctx.identity.principal_id,
    url: ctx.identity.url,
    checked_at: checkedAt,
    pending_count: summary?.pending_count ?? (pending ? 1 : 0),
    pending_count_is_lower_bound: !summary && pending,
    new_chats: summary?.new_chats.length ?? (changed ? 1 : 0),
    new_chats_is_lower_bound: !summary && changed,
    membership_changed: changed,
    scheduled_deliveries: delivered,
    failed_deliveries: (await queue(ctx)).filter((j) => j.last_error && waiting(j)).length,
    model_started: false,
    success: false,
  };
}
/** @param {any} runner */
const drainMode = (runner) =>
  runner?.mode === 'native' || runner?.mode === 'session' ? runner.mode : 'independent';
/**
 * Observes and drains the mailbox under lock.json.
 * @param {ListenerContext} ctx
 * @param {string} runnerFile
 * @param {{ native: boolean, delivered: number }} run
 */
async function checkMailbox(ctx, runnerFile, { native, delivered }) {
  const checkedAt = new Date().toISOString(),
    files = { candidate: ctx.at('candidate-summary.json'), cache: ctx.at('summary.json') },
    probePath = ctx.at('probe.json');
  try {
    const mailbox = await observe(ctx, native, { ...files, probe: probePath });
    const state = await startingState(ctx, mailbox, { checkedAt, delivered });
    /** @type {RunnerRecipe} */
    const runner = await readJSON(runnerFile, null);
    validateInputProtocol(runner);
    await drains[drainMode(runner)](ctx, { runner, mailbox, state, files });
    // Commit discovery only after successful processing; no pending-message cursor is persisted.
    if (mailbox.kind === 'probe') await privateWrite(probePath, mailbox.next);
    state.success = true;
    if (state.model_started) await privateWrite(ctx.at('last-model.json'), state);
    await privateWrite(ctx.paths.status, state);
    return state;
  } catch (error) {
    await recordFailure(ctx, checkedAt, error);
    throw error;
  } finally {
    await rm(files.candidate, { force: true });
  }
}
/**
 * listen run.
 * @param {ListenerContext} ctx
 * @returns {Promise<CheckResult>}
 */
export async function check(ctx) {
  const { settings } = ctx;
  if (!settings) throw new Error('No listener installed for this profile.');
  // Scheduled delivery has its own lock. A model waiting on peer work must not
  // postpone a due send until the next mailbox fallback interval.
  let dispatched;
  try {
    dispatched = await locked(ctx.at('outbox-lock.json'), () => flush(ctx));
  } catch (error) {
    await recordFailure(ctx, new Date().toISOString(), error);
    throw error;
  }
  const delivered = Array.isArray(dispatched) ? dispatched.length : 0;
  /** @type {RunnerRecipe | null} */
  const installedRunner = settings.runner_file ? await readJSON(settings.runner_file, null) : null;
  const native = installedRunner?.mode === 'native';
  if (native && !ctx.nativeEngine) {
    const forwarded = await forwardCheck(ctx.root);
    if (forwarded) return forwarded;
  }
  return locked(ctx.at('lock.json'), () =>
    checkMailbox(ctx, settings.runner_file, { native, delivered }),
  );
}
