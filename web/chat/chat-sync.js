// @ts-check
// Keeping the chat current. One sync runs at a time: read the change snapshot, bootstrap the
// roster once, reload the open transcripts if they changed, then open a pending link. Details
// (metadata, reply counts, receipts, reactions, unread, Inbox, tasks, task cards and who is
// working) refresh on their own path so a slow one never holds up the next message. Each step
// is fenced by the identity it started with; see docs/architecture.md, Chat sync.
/** @import { Person, Thread } from '../types.js' */
/** @import { Changes, Chat, ChatState } from './chat-state.js' */
import {
  CHANGE_INTERVAL,
  LIVE_RECONCILE_INTERVAL,
  METADATA_INTERVAL,
  TEAM_THREAD_ID,
  emptyFeed,
  customChannel,
  paused,
  stillOpen,
  viewingChat,
} from './chat-state.js';
import { absorbPeople, absorbThread, threadMetadataPath } from './chat-people.js';
import { refreshActivity, refreshPresence } from './chat-presence.js';
import { clearError, showLoadFailure } from './chat-dom.js';
import { loadThreadPage, refreshThreadList, renderSidebar } from './chat-sidebar.js';
import { loadBranch, loadFeed, refreshRootStatus, transcriptHint } from './chat-history.js';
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

// A proxy can keep sending heartbeats after losing a change event. Limit
// the extra checks to a short period in the view where the user just posted.
/** @param {ChatState} state @param {NonNullable<ChatState['awaitingReply']>} sent */
function stillWaiting(state, sent) {
  if (!viewingChat(state) || sent.selection !== state.selection) return false;
  if (sent.topic) return sent.topic === state.branch?.root.id && state.branch.latestSeq <= sent.seq;
  return state.feed.latestSeq <= sent.seq;
}
/** @param {Chat} chat */
export function liveInterval({ liveUpdates, state }) {
  if (!liveUpdates.status().healthy) return CHANGE_INTERVAL;
  const sent = state.awaitingReply;
  if (!sent) return LIVE_RECONCILE_INTERVAL;
  const age = performance.now() - sent.started;
  if (!stillWaiting(state, sent) || age >= 45000) {
    state.awaitingReply = null;
    return LIVE_RECONCILE_INTERVAL;
  }
  return age < 1500 ? 600 : CHANGE_INTERVAL;
}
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
  state.liveTimer = setTimeout(() => void refresh(chat), delay);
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
  const [discovery, people, listed] = await Promise.all([
    api('/channels'),
    api('/principals'),
    includeThreads ? loadThreadPage(chat, 0) : true,
  ]);
  if (stale()) return false;
  const listedTeam = absorbDirectory(state, { discovery, people });
  reconcileChannels(chat, discovery.custom);
  resolveEntryLink(chat);
  const selected = /** @type {string} Chosen above. */ (state.selected);
  const includesMembership = openingDirect(state, selected, includeThreads && Boolean(listed));
  if (!listedTeam && !includesMembership) {
    const current = await api(threadMetadataPath(selected)).catch((error) => {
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
// Each refresh lane compares against its own last successful snapshot.
/** @param {Changes | null | undefined} previous @param {Changes} snapshot @param {boolean} force */
function changesSince(previous, snapshot, force) {
  /** @param {...string} keys */
  return (...keys) => force || !previous || keys.some((key) => snapshot[key] !== previous[key]);
}
// Keep the ACK cursor with the receipts. A working-only sync can advance
// detailsChanges without fetching a receipt. Only a complete transcript with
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
// Decide all lookups before starting any of them. A scrolled transcript also needs new reply counts.
/** @param {ChatState} state @param {NonNullable<ChatState['detailsPending']>} request */
function detailChanges(state, { snapshot, force, metadataFresh }) {
  const changed = changesSince(state.detailsChanges, snapshot, force);
  const metadata =
    !metadataFresh &&
    (changed('threads', 'memberships') || Date.now() - state.metadataAt >= METADATA_INTERVAL);
  const content = changed('messages', 'memberships'),
    taskChanges = changed('tasks', 'memberships');
  // Anything shown may have changed: new content, new metadata or a scrolled transcript.
  const reconcile = metadata || state.visibleDirty;
  const shown = content || reconcile;
  const reuse = content && !force && !metadataFresh && !reconcile;
  state.visibleDirty = false;
  const { reads, counts } = readChanges(state, snapshot, { shown, changed });
  return { changed, metadata, content, taskChanges, shown, reads, counts, reuse };
}

// Opening a thread refreshes both panes together. Its new read mark only needs
// a reply count update, not another batch of reactions and agent receipts.
/** @param {ChatState} state @param {Changes} snapshot
 * @param {{shown:boolean,changed:ReturnType<typeof changesSince>}} visible */
function readChanges(state, snapshot, { shown, changed }) {
  const reads = shown || (changed('browser_reads') && hasExternalBrowserRead(state, snapshot));
  const counts = reads || state.rootStatusDirty || changed('closed_topics');
  state.rootStatusDirty = false;
  return { reads, counts };
}

// Ignore the SSE echo of this tab's own POST /browser/read; another tab's mark has a higher cursor.
/** @param {ChatState} state @param {Changes} snapshot */
function hasExternalBrowserRead(state, snapshot) {
  const value = snapshot.browser_reads;
  return typeof value === 'string' && /^\d+$/.test(value) && BigInt(value) > state.ownBrowserReads;
}

/** @param {Chat} chat @param {NonNullable<ChatState['detailsPending']>} request */
function startDetails(chat, request) {
  const { state, receipts, reactions, unread, tasks, taskCards } = chat;
  const { changed, metadata, content, taskChanges, shown, reads, counts, reuse } = detailChanges(
    state,
    request,
  );
  const receiptPage = shown || changed('reads') || receipts.needsRefresh();
  const jobs = /** @satisfies {[unknown, () => unknown][]} */ ([
    [metadata, () => refreshMetadata(chat, { includeThreads: false })],
    [counts, () => refreshRootStatus(chat)],
    [
      receiptPage,
      () =>
        receipts.refresh({
          revision: receiptRevision(state, request.snapshot),
          members: reuse ? state.feed.members : undefined,
        }),
    ],
    // A standalone delivery ACK moves the working cursor without a read.
    [!receiptPage && changed('working_statuses'), () => receipts.refreshDelivery()],
    [shown || changed('reactions') || reactions.needsRefresh(), reactions.refresh],
    // The Inbox count is read after shown messages are marked, so one you are reading never
    // bumps it for a moment.
    [reads, () => unread.refreshAndCount()],
    [taskChanges || metadata, tasks.refresh],
    // Asking, replacing or resolving a question moves its own cursor.
    [changed('owner_questions', 'threads'), () => refreshQuestions(chat)],
    [
      taskChanges || content || taskCards.needsRefresh(),
      () => taskCards.refresh({ force: taskChanges }),
    ],
  ])
    .filter(([wanted]) => wanted)
    .map(([, start]) => start());
  return Promise.allSettled(jobs);
}
// A rejected read reports its error once all sibling requests have settled. A partial
// read returns false so we retry without advancing the cursor.
/** @param {PromiseSettledResult<unknown>[]} results */
function readsComplete(results) {
  const failed = results.find((result) => result.status === 'rejected');
  if (failed?.reason) throw failed.reason;
  return results.every((result) => result.status === 'fulfilled' && result.value !== false);
}

/** @param {Chat} chat @param {NonNullable<ChatState['detailsPending']>} pending */
async function updateDetails(chat, pending) {
  const { state } = chat;
  const epoch = state.epoch,
    same = stillOpen(state, { thread: true });
  try {
    const results = await startDetails(chat, pending);
    if (epoch !== state.epoch) return;
    if (readsComplete(results) && same()) {
      state.detailsChanges = pending.snapshot;
      return;
    }
  } catch (error) {
    if (epoch === state.epoch) chat.actions.handleError(error);
  }
  if (epoch !== state.epoch) return;
  state.visibleDirty = true;
  if (!state.syncing) scheduleLive(chat, CHANGE_INTERVAL);
}

// Only one detail refresh runs at a time. Keep the newest queued snapshot and preserve any
// forced refresh. This work never holds up the independent transcript request.
/** @param {Chat} chat @param {NonNullable<ChatState['detailsPending']>} request */
async function refreshDetails(chat, request) {
  const { state } = chat;
  state.detailsPending = {
    ...request,
    force: request.force || Boolean(state.detailsPending?.force),
  };
  if (state.detailsRunning) return;
  const epoch = state.epoch;
  state.detailsRunning = true;
  try {
    while (epoch === state.epoch && state.detailsPending && !paused()) {
      const pending = state.detailsPending;
      state.detailsPending = null;
      await updateDetails(chat, pending);
    }
  } finally {
    if (epoch === state.epoch) state.detailsRunning = false;
  }
}
// A reconnect can supersede a stalled snapshot or transcript batch. Keep
// navigation, writes and background details outside this cancellation scope.
/** @template T @param {ChatState} state @param {(signal: AbortSignal) => Promise<T>} run */
async function syncRead(state, run) {
  const read = { controller: new AbortController(), interrupted: false };
  state.syncRead = read;
  const { signal } = read.controller;
  try {
    const result = await run(signal);
    return signal.aborted ? null : result;
  } finally {
    if (state.syncRead === read) state.syncRead = null;
  }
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
// A link waits to open until the chat it names has loaded: a message link opened earlier would
// select that chat again and restart its load.
/** @param {ChatState} state */
function pendingReady(state) {
  return viewingChat(state) && Boolean(state.pending) && state.feed.loaded;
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
  // Edits have their own lane too: an edit changes no other counter.
  refreshEdits(chat, snapshot);
  // Keeping the snapshot would make the next sync skip a transcript that did not fully load, or one
  // opened during this sync that may have loaded before the snapshot was read.
  if (complete && same()) state.changes = snapshot;
  // Details refresh even when the snapshot is not kept, so a transcript still loading or just
  // switched cannot hold up unread counts, receipts and tasks.
  void refreshDetails(chat, { snapshot, force: forced, metadataFresh });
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
  void refreshWorking(chat).then((done) => {
    if (done) working.changes = snapshot;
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
  if (pendingReady(state)) {
    await openPending(chat);
    if (epoch !== state.epoch) return false;
    updateHash(state);
  }
  commitSync(chat, snapshot, { ...sync, complete, metadataFresh });
  return complete;
}
// The delay to the next sync: soon when a change or a forced sync arrived during this one, since
// refresh() skipped it, sooner while the thread list is out of date, and after a failure the
// backed-off retry delay.
/** @param {Chat} chat @param {boolean} success */
function nextSyncDelay(chat, success) {
  const { state } = chat;
  if (!success) return state.retryDelay;
  if (state.changeQueued || state.forceSync) return 0;
  if (state.threadListDirty) return CHANGE_INTERVAL;
  return liveInterval(chat);
}
// Says what went wrong, where the transcript would be if none has loaded, and backs off.
/** @param {Chat} chat @param {any} error */
function syncFailed(chat, error) {
  const { state } = chat;
  if (viewingChat(state) && !state.feed.loaded && !state.feed.busy) showLoadFailure();
  chat.actions.handleError(error);
  state.retryDelay = Math.min(Math.max(state.retryDelay * 2, 4000), 30000);
}
/** @param {Chat} chat @param {boolean} [force] @param {ChangesRequest} [opening] */
export async function refresh(chat, force = false, opening) {
  const { state } = chat;
  // Recorded before the pause check: a force asked for while hidden or offline would be lost.
  state.forceSync ||= force;
  if (!state.me || paused()) return;
  refreshActivity(chat);
  // Before the syncing check: agent presence would otherwise wait until no sync is running.
  void refreshPresence(chat, { force });
  if (state.syncing) return;
  const sync = beginSync(state);
  let success = false;
  try {
    success = await syncSteps(chat, sync, opening ?? requestChanges(chat, sync));
  } catch (error) {
    if (sync.epoch !== state.epoch) return;
    syncFailed(chat, error);
  } finally {
    if (sync.epoch === state.epoch) {
      state.syncing = false;
      scheduleLive(chat, nextSyncDelay(chat, success));
    }
  }
}
