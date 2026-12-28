// @ts-check
// Keeping the chat current. One sync runs at a time: read the change snapshot, bootstrap the
// roster once, reload the open transcripts if they changed, then open a pending link. Details
// (metadata, reply counts, receipts, reactions, unread, Inbox, tasks, task cards and who is
// working) refresh on their own path so a slow one never holds up the next message. Each step
// is fenced by the identity it started with; see docs/architecture.md, Chat sync.
/** @import { Person, Thread } from '../types.js' */
/** @import { Changes, Chat, ChatState, DetailRequest, DetailLane } from './chat-state.js' */
import { activeRead, supersedeStalled, syncRead } from './active-read.js';
import {
  CHANGE_INTERVAL,
  failedSyncDelay,
  liveInterval,
  METADATA_INTERVAL,
  TEAM_THREAD_ID,
  emptyFeed,
  customChannel,
  changesSince,
  hasExternalBrowserRead,
  paused,
  stillOpen,
  viewingChat,
} from './chat-state.js';
import { absorbPeople, absorbThread, threadMetadataPath } from './chat-people.js';
import { refreshActivity, refreshPresence } from './chat-presence.js';
import { clearError, showLoadFailure } from './chat-dom.js';
import { loadThreadPage, refreshThreadList, renderSidebar } from './chat-sidebar.js';
import {
  catchUpBusyHistory,
  loadBranch,
  loadFeed,
  refreshCounts,
  transcriptHint,
} from './chat-history.js';
import {
  forgetConversation,
  leaveTranscript,
  reconcileChannels,
  updateHash,
  renderCurrentChannel,
} from './chat-navigation.js';
import { resolveAgentLink } from './chat-agent-links.js';
import { openPending } from './chat-jumps.js';
import { refreshWorking } from './chat-working.js';
import { refreshQuestions } from '../inbox/owner-questions.js';
import { readTranscript, refreshEdits } from './chat-edits.js';

/** @param {ChatState} state */
export function stopLive(state) {
  clearTimeout(state.liveTimer);
  state.liveTimer = null;
}
/** @param {Chat} chat @param {number} delay */
export function scheduleLive(chat, delay) {
  const { state } = chat;
  stopLive(state);
  if (!state.me || paused()) return;
  state.liveTimer = setTimeout(
    () => void refresh(chat),
    Math.min(2147483647, Math.max(delay, state.retryAt - Date.now())),
  );
}
// Load Team with the roster. A capacity error leaves other conversations usable.
/**
 * @param {ChatState} state
 * @param {{ discovery: {items:Thread[], errors?:{thread_id:string, message:string}[]}, people: {items: Person[]} }} directory
 */
function absorbDirectory(state, { discovery, people }) {
  state.teamError =
    discovery.errors?.find((error) => error.thread_id === TEAM_THREAD_ID)?.message ?? '';
  absorbPeople(state, people.items);
  for (const thread of discovery.items) absorbThread(state, thread);
  if (!state.selected) {
    state.selected = TEAM_THREAD_ID;
    state.feed = emptyFeed(state.selected);
  }
  return discovery.items.some((thread) => thread.id === state.selected);
}
// An authorized first DM page also supplies its full membership.
/** @param {ChatState} state @param {string} id @param {boolean} listed */
function openingDirect(state, id, listed) {
  return (
    listed &&
    viewingChat(state) &&
    !state.feed.loaded &&
    state.feed.threadId === id &&
    state.threads.get(id)?.kind === 'direct'
  );
}
// Resolve an agent link before loading a transcript so opening a DM never
// fetches or marks Team messages on the way there.
/** @param {Chat} chat */
function resolveEntryLink(chat) {
  const { state } = chat;
  const pending = state.pending;
  if (state.metadataAt || !pending?.direct) return;
  const selected = resolveAgentLink(chat, pending.direct);
  if (!selected) return;
  if (!viewingChat(state) || state.branch)
    return leaveTranscript(chat, 'chat', { selected, pending });
  state.selected = selected;
  state.feed = emptyFeed(selected);
}
// Load the channels, roster and optional first activity page. Fetch separate
// metadata for other conversations and for DMs outside that first load.
// Resolves to false when something did not load or a sign-in replaced it.
/** @param {Chat} chat */
async function refreshMetadata(chat, { includeThreads = true } = {}) {
  const { state, api } = chat;
  const epoch = state.epoch,
    version = state.channelVersion;
  const stale = () => epoch !== state.epoch || version !== state.channelVersion;
  // Bootstrap still requires all three reads. Replace only the slow leg,
  // leaving background directory refreshes on their normal deadline.
  const read = includeThreads
    ? (/** @type {string} */ path) =>
        activeRead(
          (signal) => api(path, { signal }),
          () => !stale(),
        )
    : api;
  const [discovery, people, listed] = await Promise.all([
    read('/channels'),
    read('/principals'),
    includeThreads ? loadThreadPage(chat, 0, read) : true,
  ]);
  if (stale()) return false;
  const listedTeam = absorbDirectory(state, { discovery, people });
  reconcileChannels(chat, discovery.custom);
  resolveEntryLink(chat);
  const selected = /** @type {string} Chosen above. */ (state.selected);
  const includesMembership = openingDirect(state, selected, includeThreads && Boolean(listed));
  if (!listedTeam && !includesMembership) {
    const current = await read(threadMetadataPath(selected)).catch((error) => {
      if (error.status === 404 && !stale()) forgetConversation(chat, selected);
      throw error;
    });
    if (stale()) return false;
    absorbThread(state, current.thread);
  }
  state.metadataAt = Date.now();
  chat.tasks.refreshPeople();
  chat.inbox.refreshPeople();
  renderCurrentChannel(chat);
  renderSidebar(chat);
  refreshActivity(chat, { force: true });
  return listed !== false;
}
// Keep the ACK cursor with the receipts. A working-only sync can advance
// the snapshot without fetching a receipt. Only a complete transcript with
// a fresh roster can establish the next page for reuse.
/** @param {ChatState} state @param {Changes} snapshot */
function receiptRevision(state, snapshot) {
  const { threadId, members } = state.feed;
  if (!members || state.changes !== snapshot) return;
  if (typeof snapshot.reads !== 'string' || typeof snapshot.working_statuses !== 'string') return;
  // Only arrivals and human seen marks can differ from the last receipt page.
  const { messages, browser_reads, ...other } = snapshot;
  return JSON.stringify([threadId, other]);
}
/** @param {ChatState} state @param {DetailLane} lane @param {DetailRequest} request */
function detailChanges(state, lane, { snapshot, force, metadataFresh, visible }) {
  const changed = changesSince(lane.changes, snapshot, force);
  const metadata =
    !metadataFresh &&
    (changed('threads', 'memberships') || Date.now() - state.metadataAt >= METADATA_INTERVAL);
  const content = changed('messages', 'memberships'),
    taskChanges = changed('tasks', 'memberships');
  // Anything shown may have changed: new content, new metadata or a scrolled transcript.
  const reconcile = metadata || visible;
  const shown = content || reconcile;
  const reuse = content && !force && !metadataFresh && !reconcile;
  const reads = shown || (changed('browser_reads') && hasExternalBrowserRead(state, snapshot));
  return { changed, metadata, content, taskChanges, shown, reads, reuse };
}

// A new snapshot can arrive before any one of these reads finishes. Compare
// with that read's last successful snapshot when its slot is free. In particular
// a slow reaction or Inbox count must never queue the next delivery receipt.
/** @param {Chat} chat @param {DetailRequest} request */
function refreshDetails(chat, request) {
  const { state, receipts, reactions, unread, tasks, taskCards } = chat;
  state.visibleDirty = false;
  /** @param {string} name @param {DetailRead} read */
  function queue(name, read) {
    const lane = state.details.get(name) ?? {};
    state.details.set(name, lane);
    lane.pending = {
      ...request,
      force: request.force || !!lane.pending?.force,
      visible: request.visible || !!lane.pending?.visible,
    };
    if (!lane.running) void drainDetails(chat, lane, read);
  }
  queue('directory', ({ metadata }) => {
    if (metadata) return refreshMetadata(chat, { includeThreads: false });
  });
  queue('receipts', ({ shown, changed, reuse }, snapshot) => {
    if (shown || changed('reads') || receipts.needsRefresh())
      return receipts.refresh({
        revision: receiptRevision(state, snapshot),
        members: reuse ? state.feed.members : undefined,
      });
    // A standalone delivery ACK moves the working cursor without a read.
    if (changed('working_statuses')) return receipts.refreshDelivery();
  });
  queue('reactions', ({ shown, changed }) => {
    if (shown || changed('reactions') || reactions.needsRefresh()) return reactions.refresh();
  });
  // Keep the Inbox count after the seen mark, so a message being read never bumps it.
  queue('unread', ({ reads }) => {
    if (reads) return unread.refreshAndCount();
  });
  queue('tasks', ({ taskChanges, metadata }) => {
    if (taskChanges || metadata) return tasks.refresh();
  });
  queue('questions', ({ changed }) => {
    if (changed('owner_questions', 'threads')) return refreshQuestions(chat);
  });
  queue('cards', ({ taskChanges, content }) => {
    if (taskChanges || content || taskCards.needsRefresh())
      return taskCards.refresh({ force: taskChanges });
  });
}
// A rejected read reports its error once all sibling requests have settled. A partial
// read returns false so we retry without advancing the cursor.
/** @param {PromiseSettledResult<unknown>[]} results */
function readsComplete(results) {
  const failed = results.find((result) => result.status === 'rejected');
  if (failed?.reason) throw failed.reason;
  return results.every((result) => result.status === 'fulfilled' && result.value !== false);
}

/** @typedef {(changes: ReturnType<typeof detailChanges>, snapshot: Changes) => unknown} DetailRead */
/** @param {Chat} chat @param {DetailLane} lane @param {DetailRead} read */
async function drainDetails(chat, lane, read) {
  const { state } = chat;
  const epoch = state.epoch;
  lane.running = true;
  try {
    while (epoch === state.epoch && lane.pending && !paused()) {
      const request = lane.pending;
      lane.pending = undefined;
      // Preserve an explicit force. A partial lookup only needs the rows
      // still missing, plus changes since this lane's last successful read.
      if (lane.retry) request[lane.retry] = true;
      const changes = detailChanges(state, lane, request);
      lane.retry = await updateDetail(chat, request.force, () => read(changes, request.snapshot));
      if (epoch !== state.epoch) return;
      ++state.detailsRevision;
      if (!lane.retry) lane.changes = request.snapshot;
      if (lane.retry && !state.syncing) scheduleLive(chat, nextSyncDelay(chat, true));
    }
  } finally {
    lane.running = false;
  }
}
// A successful read for a previous chat must not repeat its forced
// directory refresh on the newly selected chat. Recheck visible rows.
/** @param {Chat} chat @param {boolean} force @param {() => unknown} read
 * @returns {Promise<DetailLane['retry']>} */
async function updateDetail(chat, force, read) {
  const { state } = chat;
  const epoch = state.epoch,
    current = stillOpen(state, { thread: true });
  try {
    if ((await read()) !== false) return current() ? undefined : 'visible';
  } catch (error) {
    if (epoch === state.epoch) chat.actions.handleError(error);
  }
  return force ? 'force' : 'visible';
}
// The opening snapshot starts before /me. Only the sign-in that consumes it can report a failure.
/** @param {Chat} chat @param {Sync} [sync] */
export function requestChanges(chat, sync) {
  const hint = sync && !sync.forced ? transcriptHint(chat.state) : undefined;
  return syncRead(chat.state, (signal) => {
    const path = '/browser/changes';
    const read = hint
      ? readTranscript(chat, path, { signal, transcript: hint })
      : chat.api(path, { signal });
    return read.then(
      ({ transcript, ...snapshot }) => ({ snapshot, transcript, hint }),
      (error) => ({ error }),
    );
  });
}
/** @typedef {ReturnType<typeof requestChanges>} ChangesRequest */
// What changed since the last snapshot kept: whether the open transcripts need loading (always
// when forced or before the open chat first loads, so a chat whose first load
// failed is retried even when nothing changed), and the thread list.
/** @param {ChatState} state @param {Changes} snapshot @param {{ forced: boolean, listed: boolean }} sync */
function snapshotChanges(state, snapshot, { forced, listed }) {
  const changed = changesSince(state.changes, snapshot, forced);
  const content = (viewingChat(state) && !state.feed.loaded) || changed('messages', 'memberships');
  return { content, threads: !listed && (content || changed('threads') || state.threadListDirty) };
}
// Start a saved link only once its conversation is loaded. A slow message
// lookup or unread refresh must not hold up the next live sync.
/** @param {Chat} chat */
async function followPending(chat) {
  const { state } = chat;
  if (!viewingChat(state) || !state.pending || !state.feed.loaded) return;
  const current = stillOpen(state);
  try {
    await openPending(chat);
    if (current()) updateHash(state);
  } catch (error) {
    if (current()) chat.actions.handleError(error);
  }
}
/** @typedef {{ epoch: number, started: number, same: () => boolean, forced: boolean }} Sync */
// Estimate presentation at the first task after the next visible frame. Keep
// one sample in the timeline and expose each update to PerformanceObserver.
/** @param {ChatState} state @param {Sync} sync */
function measurePaint(state, sync) {
  if (paused() || !sync.same() || !viewingChat(state)) return;
  requestAnimationFrame(() =>
    setTimeout(() => {
      if (paused() || !sync.same() || !viewingChat(state)) return;
      const name = 'openrelay.sync-to-paint';
      performance.clearMeasures(name);
      performance.measure(name, { start: sync.started });
    }, 0),
  );
}
// Starts a sync: it owns the timer until it ends, and takes the forced sync asked for so far.
/** @param {ChatState} state @returns {Sync} */
function beginSync(state) {
  stopLive(state);
  state.syncing = true;
  state.changeQueued = false;
  const sync = {
    started: performance.now(),
    epoch: state.epoch,
    same: stillOpen(state, { thread: true }),
    forced: state.forceSync,
  };
  state.forceSync = false;
  return sync;
}
// Each path saves its own pre-request snapshot only after its work succeeds. An arrival during
// either path is reconciled again, never swallowed. Then the details the snapshot covers refresh.
/**
 * @param {Chat} chat @param {Changes} snapshot
 * @param {Sync & { complete: boolean, metadataFresh: boolean }} sync
 */
function commitSync(chat, snapshot, { same, forced, complete, metadataFresh }) {
  const { state } = chat;
  clearError();
  refreshWorkingLane(chat, snapshot, forced);
  const changed = changesSince(state.changes, snapshot, forced);
  refreshCounts(chat, changed, changed('browser_reads') && hasExternalBrowserRead(state, snapshot));
  // Edits have their own lane too: an edit changes no other counter.
  refreshEdits(chat, snapshot);
  // Keeping the snapshot would make the next sync skip a transcript that did not fully load, or one
  // opened during this sync that may have loaded before the snapshot was read.
  if (complete && same()) state.changes = snapshot;
  // Details refresh even when the snapshot is not kept, so a transcript still loading or just
  // switched cannot hold up unread counts, receipts and tasks.
  refreshDetails(chat, { snapshot, force: forced, metadataFresh, visible: state.visibleDirty });
  state.retryDelay = CHANGE_INTERVAL;
}
// The Working line has its own lane, so a pickup or status never waits behind slower details. It
// starts once the transcript has loaded, so an agent's reply shows before its line goes. An
// agent's pickup advances the reads counter, its post the messages counter, its reaction the
// reactions counter, and its status or delivery acknowledgment the working_statuses counter.
/** @param {Chat} chat @param {Changes} snapshot @param {boolean} forced */
function refreshWorkingLane(chat, snapshot, forced) {
  const working = chat.state.working;
  const changed = changesSince(working.changes, snapshot, forced);
  if (!changed('messages', 'memberships', 'reads', 'reactions', 'working_statuses')) return;
  // Reserve these counters immediately. Repeated hints share the pending
  // read. Only its own failure can reopen the same counters for another try.
  working.changes = snapshot;
  void refreshWorking(chat).then((done) => {
    if (!done && working.changes === snapshot) working.changes = null;
  });
}
// A deleted channel no longer has a transcript, and an unknown conversation cannot load one.
// Reconcile the directory first.
/** @param {ChatState} state @param {Changes} snapshot */
function needsDirectory(state, snapshot) {
  return (
    !state.metadataAt ||
    !state.threads.has(state.selected) ||
    (customChannel(state.selected) && snapshot.threads !== state.changes?.threads)
  );
}
// Only the current sign-in can consume a snapshot, report an error or carry a force forward.
/** @param {Chat} chat @param {Sync} sync @param {ChangesRequest} changes */
async function syncSteps(chat, sync, changes) {
  const result = await changes;
  if (sync.epoch !== chat.state.epoch) return false;
  // A reconnect superseded this read. Let the queued refresh run without failure backoff.
  if (!result) {
    chat.state.forceSync ||= sync.forced;
    return true;
  }
  if ('error' in result) throw result.error;
  const { snapshot, transcript, hint } = result;
  // A directory refresh can change selection or outlive an edit to these pages.
  const metadataFresh = needsDirectory(chat.state, snapshot);
  const pages =
    transcript && hint && !metadataFresh && sync.same() && hint === transcriptHint(chat.state)
      ? transcript
      : undefined;
  return applySnapshot(chat, sync, { snapshot, metadataFresh, pages });
}
/** @typedef {{feed?: unknown, branch?: unknown}} TranscriptPages */
/** @param {Chat} chat @param {Sync} sync @param {TranscriptPages} [pages] */
async function syncTranscripts(chat, sync, pages) {
  const { state } = chat;
  const size = () => state.feed.items.size + (state.branch?.items.size ?? 0);
  const before = size();
  catchUpBusyHistory(chat);
  const results = await syncRead(state, (signal) =>
    Promise.allSettled([
      loadFeed(chat, 'latest', { signal, first: pages?.feed }),
      loadBranch(chat, 'latest', { signal, first: pages?.branch }),
    ]),
  );
  if (results && before < size()) measurePaint(state, sync);
  return results;
}
// Bootstrap the roster, reload changed transcripts, then open a pending link.
// Resolves to whether everything loaded, or false once a newer sign-in has replaced it.
/** @param {Chat} chat @param {Sync} sync @param {{snapshot: Changes, metadataFresh:boolean, pages?: TranscriptPages}} data */
async function applySnapshot(chat, sync, { snapshot, metadataFresh, pages }) {
  const { state } = chat;
  const { epoch, forced } = sync;
  // Bootstrap already requests the first activity page after this snapshot. If a change
  // arrives during that request, the next snapshot still advances the list's counters.
  const listed = metadataFresh && (await refreshMetadata(chat));
  if (epoch !== state.epoch) return false;
  const { content, threads } = snapshotChanges(state, snapshot, { forced, listed });
  if (threads) refreshThreadList(chat);
  let complete = true;
  if (content) {
    const results = await syncTranscripts(chat, sync, pages);
    if (epoch !== state.epoch) return false;
    if (!results) {
      state.forceSync ||= forced;
      return true;
    }
    complete = readsComplete(results);
  }
  void followPending(chat);
  commitSync(chat, snapshot, { ...sync, complete, metadataFresh });
  return complete;
}
// The delay to the next sync: soon when a change or a forced sync arrived during this one, since
// refresh() skipped it, sooner while the thread list is out of date, and after a failure the
// backed-off retry delay.
/** @param {Chat} chat @param {boolean} success */
function nextSyncDelay(chat, success) {
  const { state } = chat;
  if (state.changeQueued || state.forceSync) return 0;
  if (!success) return state.feed.moreLatest || state.branch?.moreLatest ? 0 : state.retryDelay;
  // A busy metadata batch can report a partial read before this sync
  // finishes. Keep its short retry without delaying an active reply check.
  const interval = liveInterval(chat);
  if (state.threadListDirty || [...state.details.values()].some((lane) => lane.retry))
    return Math.min(interval, CHANGE_INTERVAL);
  return interval;
}
// Says what went wrong, where the transcript would be if none has loaded, and backs off.
/** @param {Chat} chat @param {any} error */
function syncFailed(chat, error) {
  const { state } = chat;
  if (viewingChat(state) && !state.feed.loaded && !state.feed.busy) showLoadFailure();
  chat.actions.handleError(error);
  return failedSyncDelay(state, error);
}
/** @param {Chat} chat */
function canRefresh(chat) {
  const { state } = chat;
  if (!state.me || paused()) return false;
  if (state.retryAt <= Date.now()) return true;
  scheduleLive(chat, 0);
  return false;
}
/** @param {Chat} chat @param {boolean} [force] @param {ChangesRequest} [opening] */
export async function refresh(chat, force = false, opening) {
  const { state } = chat;
  // Recorded before the pause check: a force asked for while hidden or offline would be lost.
  state.forceSync ||= force;
  if (!canRefresh(chat)) return;
  refreshActivity(chat);
  // Before the syncing check: agent presence would otherwise wait until no sync is running.
  void refreshPresence(chat, { force });
  if (state.syncing) return supersedeStalled(state);
  const sync = beginSync(state);
  let retry,
    success = false;
  try {
    success = await syncSteps(chat, sync, opening ?? requestChanges(chat, sync));
  } catch (error) {
    if (sync.epoch !== state.epoch) return;
    retry = syncFailed(chat, error);
  } finally {
    if (sync.epoch === state.epoch) {
      state.syncing = false;
      scheduleLive(chat, retry ?? nextSyncDelay(chat, success));
    }
  }
}
