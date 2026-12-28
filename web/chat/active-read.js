// @ts-check
/** @import { ChatState } from './chat-state.js' */
import { paused } from './chat-state.js';

// Replace a stuck GET once when it is blocking the open chat. Never retry
// an HTTP refusal, a superseded view, or a request cancelled by its caller.
// The replacement gets the ordinary network deadline.
/** @template T
 * @param {(signal:AbortSignal)=>Promise<T>} read
 * @param {()=>boolean} current
 * @param {AbortSignal} [outer] */
export async function activeRead(read, current, outer) {
  if (outer?.aborted) return read(outer);
  const attempt = new AbortController();
  const cancel = () => attempt.abort();
  const canReplace = () => !outer?.aborted && !paused() && current();
  const replace = () => {
    if (canReplace()) cancel();
  };
  outer?.addEventListener('abort', cancel, { once: true });
  const clear = watchForStall(replace);
  try {
    return await read(attempt.signal);
  } catch (error) {
    if (!attempt.signal.aborted || !canReplace()) throw error;
    return read(outer ?? new AbortController().signal);
  } finally {
    clear();
    outer?.removeEventListener('abort', cancel);
  }
}

const STALLED = 1200;
/** @param {()=>void} replace */
function watchForStall(replace) {
  const timer = setTimeout(() => {
    // An opening request can outlast a switch to another tab.
    if (paused()) {
      document.addEventListener('visibilitychange', replace);
      window.addEventListener('online', replace);
    } else replace();
  }, STALLED);
  return () => {
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', replace);
    window.removeEventListener('online', replace);
  };
}

// A live change can overtake a stuck GET even when the stream stays open.
// Only cancel that read. Give its replacement the full network deadline
// so a burst of signals cannot starve a legitimately slow connection.
/** @param {ChatState} state */
export function supersedeStalled(state) {
  const read = state.syncRead;
  if (!read || read.retry !== undefined || performance.now() - state.lastReadRetry < 15000) return;
  read.retry = setTimeout(() => {
    if (state.syncRead !== read || paused()) return;
    state.lastReadRetry = performance.now();
    state.changeQueued = true;
    read.controller.abort();
  }, STALLED);
}
// A reconnect can supersede a stalled snapshot or transcript batch. Keep
// navigation, writes and background details outside this cancellation scope.
/** @template T @param {ChatState} state @param {(signal: AbortSignal) => Promise<T>} run */
export async function syncRead(state, run) {
  /** @type {NonNullable<ChatState['syncRead']>} */
  const read = { controller: new AbortController(), interrupted: false };
  state.syncRead = read;
  if (state.awaitingReplies.length || state.sending.size || !state.metadataAt || !state.feed.loaded)
    supersedeStalled(state);
  const { signal } = read.controller;
  try {
    const result = await run(signal);
    return signal.aborted ? null : result;
  } finally {
    clearTimeout(read.retry);
    if (state.syncRead === read) state.syncRead = null;
  }
}
