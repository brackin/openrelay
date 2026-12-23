// @ts-check
// Readers see a complete snapshot because outbox.json is replaced atomically. Writers
// reload it under outbox-lock.json and validate all jobs before sending an occurrence.
import { randomUUID } from 'node:crypto';
import { writeState as privateWrite } from './private-state.mjs';
import { route } from './client-routes.mjs';
import { hasVisibleText } from './message-output.mjs';
import { interval, readJSON, locked, call, verifyIdentity } from './listener-context.mjs';
import { dispatchActive } from './listener-units.mjs';

/** @typedef {import('./listener-context.mjs').ListenerContext} ListenerContext */
/** @typedef {import('./listener-context.mjs').AutomationFlags} AutomationFlags */

const scheduleUsage =
  'Use schedule send THREAD_ID TEXT --at ISO_DATE [--every 1h], list, cancel ID, or flush.';
/** @param {unknown} value */
const validText = (value) =>
  typeof value === 'string' && hasVisibleText(value) && Buffer.byteLength(value, 'utf8') <= 16384;
/**
 * @param {string} thread
 * @param {unknown} content
 */
const validScheduledText = (thread, content) =>
  validText(content) &&
  Buffer.byteLength(JSON.stringify({ thread_id: thread, type: 'text', content }), 'utf8') <= 65536;
/** @param {unknown} value */
const validThread = (value) =>
  typeof value === 'string' && value.length <= 80 && /^thr_[A-Za-z0-9_]+$/.test(value);
/** @param {unknown} value */
const validDate = (value) =>
  typeof value === 'string' &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;
/** Whether a job still has an occurrence to send. */
export const waiting = (job) => !job.cancelled && !job.completed_at;

const badIdentity = (job, ids) =>
  !job ||
  typeof job !== 'object' ||
  Array.isArray(job) ||
  typeof job.id !== 'string' ||
  !/^job_[A-Za-z0-9_-]{1,76}$/.test(job.id) ||
  ids.has(job.id);
const badStatus = (job) =>
  (job.cancelled !== undefined && typeof job.cancelled !== 'boolean') ||
  (job.completed_at !== undefined && !validDate(job.completed_at));
const badInterval = (seconds) =>
  seconds !== undefined && (!Number.isInteger(seconds) || seconds < 30 || seconds > 86400);
const badOccurrence = (job) =>
  !validThread(job.thread_id) ||
  !validScheduledText(job.thread_id, job.content) ||
  !validDate(job.next_at) ||
  badInterval(job.every_seconds);
// Old queues have no ownership fields. New jobs must never follow a replaced profile.
const foreign = (job, identity) =>
  (job.profile_url !== undefined || job.principal_id !== undefined) &&
  (job.profile_url !== identity.url.replace(/\/$/, '') ||
    job.principal_id !== identity.principal_id);
/**
 * Checks every job in queue order; the first invalid one stops the flush.
 * @param {any[]} items
 * @param {import('./native-runtime.mjs').Identity} identity
 */
function validateOutbox(items, identity) {
  const ids = new Set();
  for (const job of items) {
    if (badIdentity(job, ids))
      throw new Error('Invalid scheduled message identity. Inspect schedule list before flushing.');
    ids.add(job.id);
    if (badStatus(job))
      throw new Error('Invalid scheduled message status. Inspect schedule list before flushing.');
    if (job.cancelled || job.completed_at) continue;
    if (badOccurrence(job))
      throw new Error(
        'Invalid scheduled message. Check its conversation, visible text, 16384 UTF-8 byte text limit, date, and interval with schedule list.',
      );
    if (foreign(job, identity))
      throw new Error(
        'Scheduled message belongs to a different connection profile. Restore that profile or cancel the job.',
      );
  }
}
/**
 * The saved queue.
 * @param {ListenerContext} ctx
 * @returns {Promise<any[]>}
 */
export async function queue(ctx) {
  const items = await readJSON(ctx.paths.queue, []);
  if (!Array.isArray(items)) throw new Error('Invalid outbox.');
  return items;
}
/**
 * Moves a sent job to its next occurrence after now, or completes a one-time job.
 * @param {any} job
 */
function advance(job) {
  if (job.every_seconds) {
    const period = job.every_seconds * 1000,
      due = Date.parse(job.next_at);
    job.next_at = new Date(
      due + (Math.floor((Date.now() - due) / period) + 1) * period,
    ).toISOString();
  } else job.completed_at = job.last_sent_at;
}
const due = (job) => waiting(job) && Date.parse(job.next_at) <= Date.now();
/**
 * Sends due occurrences while holding the outbox lock. Failed jobs stay queued for retry.
 * @param {ListenerContext} ctx
 * @param {any[]} items
 */
async function flush(ctx, items) {
  const delivered = [];
  validateOutbox(items, ctx.identity);
  const ready = items.filter(due);
  if (ready.length) await verifyIdentity(ctx);
  for (const job of ready) {
    // Fixed per occurrence, including a retry after the remote commit but before the local save.
    const key = 'scheduled-' + job.id + '-' + job.next_at;
    try {
      const reply = await call(ctx, ['send', job.thread_id, job.content], {
        OPENRELAY_IDEMPOTENCY_KEY: key,
      });
      job.last_message_id = reply.message.id;
      job.last_sent_at = new Date().toISOString();
      delete job.last_error;
      advance(job);
      delivered.push({ id: job.id, message_id: job.last_message_id });
    } catch {
      job.last_error = 'Delivery failed; occurrence retained for retry.';
    }
    await privateWrite(ctx.paths.queue, items);
  }
  return delivered;
}
/**
 * Skip lock-file writes on idle ticks. The snapshot can only rule out work. A cancellation
 * or another sender may win the lock, so always read the queue again before dispatch.
 * @param {ListenerContext} ctx
 */
export async function flushScheduled(ctx) {
  let items = await queue(ctx);
  let delivered = 0;
  validateOutbox(items, ctx.identity);
  if (items.some(due)) {
    const sent = await locked(ctx.at('outbox-lock.json'), async () => {
      items = await queue(ctx);
      return flush(ctx, items);
    });
    if (Array.isArray(sent)) delivered = sent.length;
  }
  return { delivered, failed: items.filter((j) => j.last_error && waiting(j)).length };
}
/**
 * Checks a schedule send request before anything is read from the instance.
 * @param {AutomationFlags} f
 * @returns {[string, string, number | undefined]} The thread, the text and the interval.
 */
function sendRequest(f) {
  if (f.positionals.length !== 2 || !f.at) throw new Error(scheduleUsage);
  const [thread, content] = f.positionals;
  if (!validThread(thread) || !validScheduledText(thread, content))
    throw new Error(
      'Provide a valid conversation and at least one visible character (max 16384 UTF-8 bytes and 64 KiB serialized request).',
    );
  if (!/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(f.at) || !Number.isFinite(Date.parse(f.at)))
    throw new Error('Use an ISO date with timezone, such as 2026-10-15T09:00:00+08:00.');
  return [thread, content, f.every ? interval(f.every) : undefined];
}
/**
 * Queues a new job bound to this profile's identity and instance.
 * @param {ListenerContext} ctx
 * @param {any[]} items
 * @param {AutomationFlags} f
 */
async function send(ctx, items, f) {
  const { identity } = ctx,
    [thread, content, every] = sendRequest(f);
  await verifyIdentity(ctx);
  // Queueing needs membership, not history; do not create agent read receipts.
  await ctx.api(route('read_thread', thread), { query: '?metadata_only=1' });
  const job = {
    id: 'job_' + randomUUID(),
    thread_id: thread,
    content,
    next_at: new Date(/** @type {string} */ (f.at)).toISOString(),
    profile_url: identity.url.replace(/\/$/, ''),
    principal_id: identity.principal_id,
    ...(every ? { every_seconds: every } : {}),
  };
  items.push(job);
  await privateWrite(ctx.paths.queue, items);
  const dispatch = await dispatchActive(ctx);
  return {
    job,
    listener_configured: Boolean(ctx.settings),
    automatic_dispatch: dispatch,
    next: dispatch
      ? 'Delivered on the next listener tick.'
      : 'Run schedule flush from your host scheduler, or install a listener.',
  };
}
/**
 * Marks a job cancelled; it stays in the queue.
 * @param {ListenerContext} ctx
 * @param {any[]} items
 * @param {string | undefined} id
 */
async function cancel(ctx, items, id) {
  const job = items.find((x) => x?.id === id);
  if (!job) throw new Error('Unknown scheduled message.');
  job.cancelled = true;
  await privateWrite(ctx.paths.queue, items);
  return { cancelled: true, id: job.id };
}
/**
 * The schedule command, under outbox-lock.json.
 * @param {ListenerContext} ctx
 * @param {string | undefined} action
 * @param {AutomationFlags} f
 */
export const schedule = (ctx, action, f) =>
  locked(ctx.at('outbox-lock.json'), async () => {
    const items = await queue(ctx);
    if (action === 'list')
      return {
        jobs: items,
        listener_configured: Boolean(ctx.settings),
        automatic_dispatch: await dispatchActive(ctx),
      };
    if (action === 'cancel') return cancel(ctx, items, f.positionals[0]);
    if (action === 'flush') return { delivered: await flush(ctx, items) };
    if (action !== 'send') throw new Error(scheduleUsage);
    return send(ctx, items, f);
  });
