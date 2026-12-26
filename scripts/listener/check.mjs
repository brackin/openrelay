// @ts-check
// listen run: one mailbox check. The order is part of the contract:
//   1. a native recipe's check is forwarded to the watch process's resident runtime when one
//      answers, and ends there;
//   2. under lock.json: observe the mailbox, drain it by delivery mode (drains.mjs),
//      then commit probe.json (membership is committed only after successful processing),
//      last-model.json when a model turn started, and status.json. Failures are recorded and thrown.
import { isDeepStrictEqual } from 'node:util';
import { forwardCheck } from './process.mjs';
import { writeState as privateWrite } from '../shared/private-state.mjs';
import { readJSON, locked, probeMailbox, recordFailure } from './context.mjs';
import { validateInputProtocol } from './recipes.mjs';
import { drains } from './drains.mjs';

/** @typedef {import('./context.mjs').ListenerContext} ListenerContext */
/** @typedef {import('./context.mjs').RunnerRecipe} RunnerRecipe */
/**
 * @typedef {{ url: string, principal_id: string, membership_cursor: string }} ProbeCursor
 * @typedef {{ pending: boolean, changed: boolean, next: ProbeCursor, dirty: boolean }} Mailbox
 */
/**
 * The result of one `listen run` check.
 * @typedef {import('./context.mjs').SkippedCheck} SkippedCheck
 * @typedef {{ forwarded: true, awaiting_processing: true }} ForwardedCheck
 * @typedef {{ principal_id: string, url: string, checked_at: string, success: boolean, pending_count: number, pending_count_is_lower_bound: boolean,
 *   new_chats: number, new_chats_is_lower_bound: boolean, membership_changed: boolean,
 *   model_started: boolean, model_finished_at?: string, acknowledged?: number, pending_after?: boolean,
 *   [native: string]: unknown }} CompletedCheck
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
  const previous = await readJSON(probePath).catch(() => null);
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
 * @param {string} checkedAt
 * @returns {CompletedCheck}
 */
function startingState(ctx, mailbox, checkedAt) {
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
    model_started: false,
    success: false,
  };
}
/** @param {any} runner */
const drainMode = (runner) => (runner?.mode === 'native' ? 'native' : 'independent');
function checkResident({ nativeEngine: engine, identity }, runner) {
  // Watch reloads settings on every check, but a resident peer keeps its original
  // credentials, workspace and model configuration until the listener restarts.
  if (
    engine?.identity &&
    (engine.identity.url !== identity.url ||
      engine.identity.principal_id !== identity.principal_id ||
      engine.identity.token !== identity.token ||
      !isDeepStrictEqual(engine.runner, runner))
  )
    throw Error('Listener profile or recipe changed. Restart the listener before receiving.');
}
/**
 * Observes and drains the mailbox under lock.json.
 * @param {ListenerContext} ctx
 * @param {string} runnerFile
 */
async function checkMailbox(ctx, runnerFile) {
  const checkedAt = new Date().toISOString(),
    probePath = ctx.at('probe.json');
  try {
    /** @type {RunnerRecipe} */
    const runner = await readJSON(runnerFile);
    checkResident(ctx, runner);
    const mailbox = await observe(ctx, runner?.mode === 'native', probePath);
    const state = startingState(ctx, mailbox, checkedAt);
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
  // Older installs lack delivery_mode. Read the actual recipe under the check lock.
  if (
    !ctx.nativeEngine &&
    settings.runner_file &&
    (settings.delivery_mode ?? (await readJSON(settings.runner_file))?.mode) === 'native'
  ) {
    const forwarded = await forwardCheck(ctx.root);
    if (forwarded) return forwarded;
  }
  return locked(ctx.at('lock.json'), () => checkMailbox(ctx, settings.runner_file));
}
