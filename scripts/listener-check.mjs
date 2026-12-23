// @ts-check
// listen run: one mailbox check. The order is part of the contract:
//   1. flush due scheduled messages under outbox-lock.json (a failure is recorded and thrown);
//   2. a native recipe's check is forwarded to the watch process's resident runtime when one
//      answers, and ends there;
//   3. under lock.json: observe the mailbox, drain it by delivery mode (listener-drains.mjs),
//      then commit probe.json (membership is committed only after successful processing),
//      last-model.json when a model turn started, and status.json. Failures are recorded and thrown.
import { forwardCheck } from './listener-process.mjs';
import { writeState as privateWrite } from './private-state.mjs';
import { readJSON, locked, probeMailbox, recordFailure } from './listener-context.mjs';
import { flushScheduled } from './listener-outbox.mjs';
import { validateInputProtocol } from './listener-recipes.mjs';
import { drains } from './listener-drains.mjs';

/** @typedef {import('./listener-context.mjs').ListenerContext} ListenerContext */
/** @typedef {import('./listener-context.mjs').RunnerRecipe} RunnerRecipe */
/**
 * @typedef {{ url: string, principal_id: string, membership_cursor: string }} ProbeCursor
 * @typedef {{ pending: boolean, changed: boolean, next: ProbeCursor, dirty: boolean }} Mailbox
 */
/**
 * The result of one `listen run` check.
 * @typedef {import('./listener-context.mjs').SkippedCheck} SkippedCheck
 * @typedef {{ forwarded: true, awaiting_processing: true }} ForwardedCheck
 * @typedef {{ principal_id: string, url: string, checked_at: string, success: boolean, pending_count: number, pending_count_is_lower_bound: boolean,
 *   new_chats: number, new_chats_is_lower_bound: boolean, membership_changed: boolean, scheduled_deliveries: number, failed_deliveries: number,
 *   model_started: boolean, model_finished_at?: string, acknowledged?: number, pending_after?: boolean,
 *   wake_submitted?: true, wake_suppressed?: true, wake_transport?: string, awaiting_processing?: true, [native: string]: unknown }} CompletedCheck
 * @typedef {SkippedCheck | ForwardedCheck | CompletedCheck} CheckResult
 */
/**
 * Save the first cursor even when it is zero and the inbox has no new chats.
 * @param {ListenerContext} ctx
 * @param {boolean} native
 * @param {string} probePath
 * @returns {Promise<Mailbox>}
 */
async function observe(ctx, native, probePath) {
  const answer = await probeMailbox(ctx, native);
  const previous = await readJSON(probePath, null).catch(() => null);
  /** @type {ProbeCursor} */
  const next = {
    url: ctx.identity.url,
    principal_id: ctx.identity.principal_id,
    membership_cursor: answer.membership_cursor,
  };
  const dirty =
    previous?.url !== next.url ||
    previous.principal_id !== next.principal_id ||
    previous.membership_cursor !== next.membership_cursor;
  return {
    next,
    pending: answer.pending,
    dirty,
    changed: dirty && Boolean(previous || next.membership_cursor !== '0'),
  };
}
/**
 * The check's starting state, before any model turn.
 * @param {ListenerContext} ctx
 * @param {Mailbox} mailbox
 * @param {{ delivered: number, failed: number, checkedAt: string }} run
 * @returns {CompletedCheck}
 */
function startingState(ctx, mailbox, { delivered, failed, checkedAt }) {
  const { pending, changed } = mailbox;
  return {
    principal_id: ctx.identity.principal_id,
    url: ctx.identity.url,
    checked_at: checkedAt,
    pending_count: Number(pending),
    pending_count_is_lower_bound: pending,
    new_chats: Number(changed),
    new_chats_is_lower_bound: changed,
    membership_changed: changed,
    scheduled_deliveries: delivered,
    failed_deliveries: failed,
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
 * @param {{ delivered: number, failed: number }} outbox
 */
async function checkMailbox(ctx, runnerFile, outbox) {
  const checkedAt = new Date().toISOString(),
    probePath = ctx.at('probe.json');
  try {
    /** @type {RunnerRecipe} */
    const runner = await readJSON(runnerFile, null);
    const mailbox = await observe(ctx, runner?.mode === 'native', probePath);
    const state = startingState(ctx, mailbox, { ...outbox, checkedAt });
    validateInputProtocol(runner);
    await drains[drainMode(runner)](ctx, { runner, mailbox, state });
    // Commit discovery only after successful processing; no pending-message cursor is persisted.
    if (mailbox.dirty) await privateWrite(probePath, mailbox.next);
    state.success = true;
    if (state.model_started) await privateWrite(ctx.at('last-model.json'), state);
    await privateWrite(ctx.paths.status, state);
    return state;
  } catch (error) {
    await recordFailure(ctx, checkedAt, error);
    throw error;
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
  let outbox;
  try {
    outbox = await flushScheduled(ctx);
  } catch (error) {
    await recordFailure(ctx, new Date().toISOString(), error);
    throw error;
  }
  // Older installs lack delivery_mode. Read the actual recipe under the check lock.
  if (
    !ctx.nativeEngine &&
    settings.runner_file &&
    (settings.delivery_mode ?? (await readJSON(settings.runner_file, null))?.mode) === 'native'
  ) {
    const forwarded = await forwardCheck(ctx.root);
    if (forwarded) return forwarded;
  }
  return locked(ctx.at('lock.json'), () => checkMailbox(ctx, settings.runner_file, outbox));
}
