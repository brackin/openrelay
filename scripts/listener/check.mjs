// @ts-check
// listen run: one mailbox check. The order is part of the contract:
//   1. a native recipe's check is forwarded to the watch process's resident runtime when one
//      answers, and ends there;
//   2. under lock.json: observe the mailbox, drain it by delivery mode (drains.mjs),
//      then commit probe.json (membership is committed only after successful processing),
//      last-model.json when a model turn started, and status.json. Failures are recorded and thrown.
import { isDeepStrictEqual } from 'node:util';
import { forwardCheck } from './process.mjs';
import { writeState } from '../shared/private-state.mjs';
import { readJSON, locked, probeMailbox } from './context.mjs';
import { validateInputProtocol } from './recipes.mjs';
import { drain } from './drains.mjs';

/** @typedef {import('./context.mjs').ListenerContext} ListenerContext */
/** @typedef {import('./context.mjs').RunnerRecipe} RunnerRecipe */
/**
 * The result of one `listen run` check.
 * @typedef {import('./context.mjs').SkippedCheck} SkippedCheck
 * @typedef {{ forwarded: true, awaiting_processing: true }} ForwardedCheck
 * @typedef {{ principal_id: string, url: string, checked_at: string, success: boolean, pending_count: number, pending_count_is_lower_bound: boolean,
 *   new_chats: number, new_chats_is_lower_bound: boolean, membership_changed: boolean,
 *   model_started: boolean, model_finished_at?: string, acknowledged?: number, pending_after?: boolean, more_available?: boolean,
 *   [native: string]: unknown }} CompletedCheck
 * @typedef {SkippedCheck | ForwardedCheck | CompletedCheck} CheckResult
 */
/**
 * Save the first cursor even when it is zero and the inbox has no new chats.
 * @param {ListenerContext} ctx
 * @param {{membership_cursor:string,pending:boolean}} answer
 * @param {string} probePath
 */
export async function observe(ctx, answer, probePath) {
  const previous = await readJSON(probePath).catch(() => null);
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
    previous,
    changed: Boolean(
      previous?.unreported || (dirty && (previous || next.membership_cursor !== '0')),
    ),
  };
}
/** @param {ListenerContext} ctx @param {RunnerRecipe} runner */
export function checkResident({ nativeEngine: engine, identity }, runner) {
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
/** @param {ListenerContext} ctx @param {CompletedCheck} state */
export async function recordCheck(ctx, state) {
  state.success = !state.error;
  if (state.error) {
    const previous = await readJSON(ctx.paths.status).catch(() => null);
    if (previous?.error !== state.error)
      console.warn(
        JSON.stringify({ code: 'managed_mailbox_stuck', principal_id: state.principal_id }),
      );
  }
  if (state.model_started) await writeState(ctx.at('last-model.json'), state);
  await writeState(ctx.paths.status, state);
}
/**
 * Observes and drains the mailbox under lock.json.
 * @param {ListenerContext} ctx
 * @param {string} runnerFile
 */
async function checkMailbox(ctx, runnerFile) {
  const probePath = ctx.at('probe.json');
  const initial = {
    principal_id: ctx.identity.principal_id,
    url: ctx.identity.url,
    checked_at: new Date().toISOString(),
  };
  try {
    /** @type {RunnerRecipe} */
    const runner = await readJSON(runnerFile);
    checkResident(ctx, runner);
    const { pending, changed, previous, next } = await observe(
      ctx,
      await probeMailbox(ctx, runner?.mode === 'native'),
      probePath,
    );
    /** @type {CompletedCheck} */
    const state = {
      ...initial,
      pending_count: Number(pending),
      pending_count_is_lower_bound: pending,
      new_chats: Number(changed),
      new_chats_is_lower_bound: changed,
      membership_changed: changed,
      model_started: false,
      success: false,
    };
    validateInputProtocol(runner);
    if (pending) await drain(ctx, runner, state);
    // Keep an unreported membership change across idle checks until a turn acknowledges work.
    const checkpoint =
      changed && (!state.model_started || state.acknowledged === 0)
        ? { ...next, unreported: true }
        : next;
    if (!isDeepStrictEqual(previous, checkpoint)) await writeState(probePath, checkpoint);
    await recordCheck(ctx, state);
    return state;
  } catch (error) {
    await writeState(ctx.paths.status, { ...initial, success: false, error: error.message });
    throw error;
  }
}
// Older installs lack delivery_mode. Always reload the recipe under the check lock.
/** @param {import('./context.mjs').ListenerSettings} settings */
async function nativeListener(settings) {
  return (
    settings.runner_file &&
    (settings.delivery_mode ?? (await readJSON(settings.runner_file))?.mode) === 'native'
  );
}
/**
 * listen run.
 * @param {ListenerContext} ctx
 * @returns {Promise<CheckResult>}
 */
export async function check(ctx) {
  const { settings } = ctx;
  if (!settings) throw new Error('No listener installed for this profile.');
  if (!ctx.nativeEngine && (await nativeListener(settings))) {
    const forwarded = await forwardCheck(ctx.root);
    if (forwarded) return forwarded;
  }
  const result = await locked(ctx.at('lock.json'), () => checkMailbox(ctx, settings.runner_file));
  // A standalone check runs just one page. Once it releases the lock, tell
  // the watch about progress even if the stream missed a mid-turn arrival.
  // The watch itself (null or a native engine) already consumes this result.
  if (ctx.nativeEngine === undefined && 'more_available' in result && result.more_available)
    await forwardCheck(ctx.root, 'more');
  return result;
}
