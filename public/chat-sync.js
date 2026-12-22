// @ts-check
// Keeping the chat current. One sync runs at a time: read the change snapshot, bootstrap the
// roster once, reload the open transcripts if they changed, then open a pending link. Details
// (metadata, reply counts, receipts, reactions, unread, Inbox, tasks, task cards and who is
// working) refresh on their own path so a slow one never holds up the next message. Each step
// is fenced by the identity it started with; see docs/architecture.md, Chat sync.
/** @import { Changes, Chat, ChatState } from './chat-state.js' */
import { $ } from './dom.js';
import { METADATA_BATCH_SIZE } from './message-metadata.js';
import { setArrivalPill } from './chat-feedback.js';
import {
  CHANGE_INTERVAL,
  FALLBACK_INTERVAL,
  LIVE_RECONCILE_INTERVAL,
  METADATA_INTERVAL,
  PANES,
  emptyFeed,
  customChannel,
  paused,
  stillOpen,
  viewingChat,
} from './chat-state.js';
import { absorbPeople, members } from './chat-people.js';
import { refreshActivity, refreshPresence } from './chat-presence.js';
import { setError } from './chat-dom.js';
import { farFromEnd, nearBottom, rememberChannel, scrollToEnd } from './chat-scroll.js';
import { loadThreadPage, refreshThreadList, renderSidebar } from './chat-sidebar.js';
import { loadBranch, loadFeed, refreshRootStatus } from './chat-history.js';
import { reconcileChannels, updateHash, renderCurrentChannel } from './chat-navigation.js';
import { openPending } from './chat-jumps.js';
import { refreshWorking } from './chat-working.js';
import { refreshQuestions } from './owner-questions.js';
import { refreshEdits } from './chat-edits.js';

// A healthy live stream only needs an occasional check; otherwise check often.
/** @param {Chat} chat */
export function liveInterval({ liveUpdates }) {
  return liveUpdates.status().healthy ? LIVE_RECONCILE_INTERVAL : CHANGE_INTERVAL;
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
  state.liveTimer = setTimeout(() => {
    void refresh(chat);
  }, delay);
}
/** @param {Chat} chat */
async function loadChannels({ api }) {
  try {
    return await api('/channels');
  } catch (error) {
    // Cached frontend assets can outlive a rollback to a Team-only server.
    if (error.status !== 404) throw error;
    return { items: [(await api('/team?metadata_only=1')).thread] };
  }
}
// Keeps the shared channels, their errors and the roster; with no conversation chosen yet, the
// chat opens Team.
/** @param {ChatState} state @param {{ discovery: any, people: any }} directory */
function absorbDirectory(state, { discovery, people }) {
  const channels = discovery.items;
  state.channelErrors = new Map((discovery.errors || []).map((error) => [error.thread_id, error]));
  state.channels = new Map(channels.map((thread) => [thread.id, thread]));
  state.team = state.channels.get('thr_team') || state.team;
  absorbPeople(state, people.items);
  for (const thread of channels) {
    state.threads.set(thread.id, thread);
    absorbPeople(state, members(thread));
  }
  if (!state.selected) {
    state.selected = state.team?.id || 'thr_team';
    state.feed = emptyFeed(state.selected);
  }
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
    loadChannels(chat),
    api('/principals'),
    includeThreads ? loadThreadPage(chat, 0) : true,
  ]);
  if (stale()) return false;
  absorbDirectory(state, { discovery, people });
  reconcileChannels(chat, discovery.custom);
  const selected = /** @type {string} Chosen above. */ (state.selected);
  const includesMembership = openingDirect(state, selected, includeThreads && Boolean(listed));
  if (!state.channels.has(selected) && !includesMembership) {
    const current = await api(`/threads/${encodeURIComponent(selected)}?metadata_only=1`);
    if (stale()) return false;
    state.threads.set(current.thread.id, current.thread);
    absorbPeople(state, members(current.thread));
  }
  state.metadataAt = Date.now();
  chat.tasks.refreshPeople();
  renderCurrentChannel(chat);
  renderSidebar(chat);
  refreshActivity(state, { force: true });
  return listed !== false;
}
/**
 * One details refresh asked for: the snapshot it covers, whether everything must be read, and
 * whether the sync just read the metadata.
 * @typedef {{ snapshot: Changes | null, force: boolean, metadataFresh: boolean }} DetailsRequest
 * Which details to read, from what changed since the snapshot last kept.
 * @typedef {{ metadata: boolean, content: boolean, taskChanges: boolean, shown: boolean, reads: boolean,
 *   changed: (key: string) => boolean }} DetailsWanted
 */
// Takes the reply-count flag: what the reader may see changed with new content, new metadata or a
// scrolled transcript.
/** @param {ChatState} state @param {DetailsRequest & { previous: Changes | null }} request @returns {DetailsWanted} */
function wantedDetails(state, { snapshot, force, metadataFresh, previous }) {
  const changed = (key) => force || !snapshot || !previous || snapshot[key] !== previous[key];
  const metadata =
    !metadataFresh &&
    (changed('threads') ||
      changed('memberships') ||
      Date.now() - state.metadataAt >= METADATA_INTERVAL);
  const content = changed('messages') || changed('memberships'),
    taskChanges = changed('tasks') || changed('memberships');
  // Anything shown may have changed: new content, new metadata or a scrolled transcript.
  const shown = content || metadata || state.rootStatusDirty;
  state.rootStatusDirty = false;
  const reads = shown || changed('browser_reads');
  return { metadata, content, taskChanges, shown, reads, changed };
}
// Starts every wanted lookup at once. Whether each is wanted is decided before any starts.
/** @param {Chat} chat @param {DetailsWanted} wanted */
function startDetails(chat, { metadata, content, taskChanges, shown, reads, changed }) {
  const { receipts, reactions, unread, tasks, taskCards } = chat;
  return /** @satisfies {[unknown, () => unknown][]} */ ([
    [metadata, () => refreshMetadata(chat, { includeThreads: false })],
    [reads, () => refreshRootStatus(chat)],
    [shown || changed('reads') || receipts.needsRefresh(), receipts.refresh],
    [shown || changed('reactions') || reactions.needsRefresh(), reactions.refresh],
    // The Inbox count is read after shown messages are marked, so one you are reading never
    // bumps it for a moment.
    [reads, () => unread.refreshAndCount()],
    [taskChanges || metadata, tasks.refresh],
    // Asking, replacing or resolving a question moves its own cursor.
    [changed('owner_questions') || changed('threads'), () => refreshQuestions(chat)],
    [
      taskChanges || content || taskCards.needsRefresh(),
      () => taskCards.refresh({ force: taskChanges }),
    ],
  ])
    .filter(([wanted]) => wanted)
    .map(([, start]) => start());
}
// Keeps the snapshot once every lookup succeeded for the same view; otherwise the reply counts are
// read again and a sync follows soon.
/**
 * @param {Chat} chat @param {Changes | null} snapshot
 * @param {{ results: PromiseSettledResult<unknown>[], same: () => boolean, current: () => boolean }} outcome
 */
function settleDetails(chat, snapshot, { results, same, current }) {
  const { state } = chat;
  const complete = results.every(
    (result) => result.status === 'fulfilled' && result.value !== false,
  );
  if (complete && same()) state.detailsChanges = snapshot;
  else {
    state.rootStatusDirty = true;
    const error = results.find((result) => result.status === 'rejected')?.reason;
    if (error) chat.actions.handleError(error);
    if (current() && !state.syncing) scheduleLive(chat, CHANGE_INTERVAL);
  }
}
// Refreshes details while requests are pending, the identity is unchanged and the page is shown.
/** @param {Chat} chat @param {() => boolean} current */
async function runDetails(chat, current) {
  const { state } = chat;
  while (current() && state.detailsPending && !paused()) {
    const { snapshot, force, metadataFresh } = state.detailsPending;
    state.detailsPending = null;
    // Captured before any lookup starts, so a switch during them is noticed.
    const same = stillOpen(state, { thread: true }),
      previous = state.detailsChanges;
    const jobs = startDetails(
      chat,
      wantedDetails(state, { snapshot, force, metadataFresh, previous }),
    );
    // Every component gets a chance to settle. One failed lookup cannot skip
    // unrelated updates; its snapshot remains unconsumed for the next retry.
    const results = await Promise.allSettled(jobs);
    if (!current()) return;
    settleDetails(chat, snapshot, { results, same, current });
  }
}
// Message bodies have a short, independent reconciliation path. Sidebar, reads
// and cards may be slow, but must never hold up the next incoming message.
/** @param {Chat} chat @param {{ snapshot: Changes | null, force?: boolean, metadataFresh?: boolean }} request */
function refreshDetails(chat, { snapshot, force = false, metadataFresh = false }) {
  const { state } = chat;
  state.detailsPending = {
    snapshot,
    force: force || Boolean(state.detailsPending?.force),
    metadataFresh,
  };
  if (state.detailsRunning) return;
  const token = {},
    epoch = state.epoch;
  state.detailsRunning = token;
  const current = () => epoch === state.epoch && state.detailsRunning === token;
  void runDetails(chat, current)
    .catch((error) => {
      if (current()) chat.actions.handleError(error);
    })
    .finally(() => {
      if (!current()) return;
      state.detailsRunning = null;
      if (state.detailsPending && !paused()) refreshDetails(chat, state.detailsPending);
    });
}
// People read a change snapshot; agents, and servers without one, poll instead.
/** @param {ChatState} state */
export function readsChanges(state) {
  return state.me?.kind !== 'agent' && state.changesSupported;
}
// A signed-out, agent or superseded boot discards this request. Capture errors immediately
// so only a sync that actually consumes the result can report one or enter fallback polling.
/** @param {Chat} chat */
export function requestChanges({ api }) {
  return api('/browser/changes').then(
    (snapshot) => ({ snapshot }),
    (error) => ({ error }),
  );
}
/** @typedef {ReturnType<typeof requestChanges>} ChangesRequest */
// The change snapshot is read before any data it covers. A server without it is polled from then on.
/** @param {Chat} chat @param {ChangesRequest} [request] */
async function readChanges(chat, request = requestChanges(chat)) {
  const { state } = chat,
    epoch = state.epoch;
  const result = await request;
  if ('snapshot' in result) return result.snapshot;
  if (result.error?.status !== 404) throw result.error;
  if (epoch === state.epoch) state.changesSupported = false;
  return null;
}
// What changed since the last snapshot kept: whether the open transcripts need loading (always
// when forced, without a snapshot, or before the open chat first loads, so a chat whose first load
// failed is retried even when nothing changed), and the thread list.
/** @param {ChatState} state @param {Changes | null} snapshot @param {{ forced: boolean, listed: boolean }} sync */
function snapshotChanges(state, snapshot, { forced, listed }) {
  const previous = state.changes,
    changed = (key) => !previous || snapshot?.[key] !== previous[key];
  const content =
    forced ||
    !snapshot ||
    (viewingChat(state) && !state.feed.loaded) ||
    changed('messages') ||
    changed('memberships');
  return { content, threads: !listed && (content || changed('threads') || state.threadListDirty) };
}
// Whether both transcripts loaded; a failed load throws its error.
/** @param {PromiseSettledResult<unknown>[]} results */
function transcriptsComplete(results) {
  const error = results.find((result) => result.status === 'rejected')?.reason;
  if (error) throw error;
  return !results.some((result) => result.status === 'fulfilled' && result.value === false);
}
// A link waits to open until the chat it names has loaded: a message link opened earlier would
// select that chat again and restart its load.
/** @param {ChatState} state */
function pendingReady(state) {
  return viewingChat(state) && Boolean(state.pending) && state.feed.loaded;
}
/** @typedef {{ epoch: number, same: () => boolean, forced: boolean }} Sync */
// Starts a sync: it owns the timer until it ends, and takes the forced sync asked for so far.
/** @param {ChatState} state @returns {Sync} */
function beginSync(state) {
  stopLive(state);
  state.syncing = true;
  state.changeQueued = false;
  const sync = {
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
 * @param {Chat} chat @param {Changes | null} snapshot
 * @param {Sync & { complete: boolean, metadataFresh: boolean }} sync
 */
function commitSync(chat, snapshot, { same, forced, complete, metadataFresh }) {
  const { state } = chat;
  refreshWorkingLane(chat, snapshot, forced);
  // Edits have their own lane too: an edit changes no other counter.
  refreshEdits(chat, snapshot);
  // Keeping the snapshot would make the next sync skip a transcript that did not fully load, or one
  // opened during this sync that may have loaded before the snapshot was read.
  if (complete && same()) state.changes = snapshot;
  // Details refresh even when the snapshot is not kept, so a transcript still loading or just
  // switched cannot hold up unread counts, receipts and tasks.
  refreshDetails(chat, { snapshot, force: forced, metadataFresh });
  setError();
  state.retryDelay = CHANGE_INTERVAL;
}
// The Working line has its own lane, so a pickup or status never waits behind slower details. It
// starts once the transcript has loaded, so an agent's reply shows before its line goes. An
// agent's pickup advances the reads counter, its post the messages counter and its status the
// working_statuses counter.
/** @param {Chat} chat @param {Changes | null} snapshot @param {boolean} forced */
function refreshWorkingLane(chat, snapshot, forced) {
  const working = chat.state.working,
    previous = working.changes;
  const changed = (/** @type {string} */ key) =>
    forced || !snapshot || !previous || snapshot[key] !== previous[key];
  if (!['messages', 'memberships', 'reads', 'working_statuses'].some(changed)) return;
  void refreshWorking(chat).then((done) => {
    if (done && snapshot) working.changes = snapshot;
  });
}
// A deleted channel no longer has a transcript. Reconcile its directory first.
/** @param {ChatState} state @param {Changes|null} snapshot */
function needsDirectory(state, snapshot) {
  return (
    !state.metadataAt ||
    (customChannel(state.selected) && (!snapshot || snapshot.threads !== state.changes?.threads))
  );
}
// One sync's steps, each fenced by the identity it started with: read the change snapshot,
// bootstrap the roster, reload the open transcripts if they changed, then open a pending link.
// Resolves to whether everything loaded, or false once a newer sign-in has replaced it.
/** @param {Chat} chat @param {Sync} sync @param {ChangesRequest} [opening] */
async function syncSteps(chat, sync, opening) {
  const { state } = chat;
  const { epoch, forced } = sync;
  const snapshot = readsChanges(state) ? await readChanges(chat, opening) : null;
  if (epoch !== state.epoch) return false;
  const metadataFresh = needsDirectory(state, snapshot);
  // Bootstrap already requests the first activity page after this snapshot. If a change
  // arrives during that request, the next snapshot still advances the list's counters.
  const listed = metadataFresh && (await refreshMetadata(chat));
  if (epoch !== state.epoch) return false;
  const { content, threads } = snapshotChanges(state, snapshot, { forced, listed });
  if (threads) refreshThreadList(chat);
  let complete = true;
  if (content) {
    const results = await Promise.allSettled([loadFeed(chat), loadBranch(chat)]);
    if (epoch !== state.epoch) return false;
    complete = transcriptsComplete(results);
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
  if (state.changeQueued || state.forceSync) return 80;
  if (state.threadListDirty) return CHANGE_INTERVAL;
  return state.me?.kind === 'agent' || !state.changesSupported
    ? FALLBACK_INTERVAL
    : liveInterval(chat);
}
/** @param {Chat} chat @param {boolean} [force] @param {ChangesRequest} [opening] */
export async function refresh(chat, force = false, opening) {
  const { state } = chat;
  // Recorded before the pause check: a force asked for while hidden or offline would be lost.
  state.forceSync ||= force;
  if (!state.me || paused()) return;
  refreshActivity(state);
  // Before the syncing check: agent presence would otherwise wait until no sync is running.
  void refreshPresence(chat, { force });
  if (state.syncing) return;
  const sync = beginSync(state);
  let success = false;
  try {
    success = await syncSteps(chat, sync, opening);
  } catch (error) {
    if (sync.epoch !== state.epoch) return;
    chat.actions.handleError(error);
    state.retryDelay = Math.min(Math.max(state.retryDelay * 2, 4000), 30000);
  } finally {
    if (sync.epoch === state.epoch) {
      state.syncing = false;
      scheduleLive(chat, nextSyncDelay(chat, success));
    }
  }
}
// The two panes share a single scheduled sync, even when both come back at once.
/** @param {Chat} chat */
function refreshShown(chat, programmaticScroll = false) {
  const { state } = chat;
  state.rootStatusDirty = true;
  if (programmaticScroll) chat.reactions.refreshAfterScroll();
  else if (state.syncing) state.changeQueued = true;
  else scheduleLive(chat, 120);
}
/** @param {Chat} chat @param {typeof PANES[keyof typeof PANES]} pane @param {HTMLElement} scroll */
function observePaneSize(chat, pane, scroll) {
  const { state } = chat;
  // A transcript at its end stays there when it changes size, as when its composer grows.
  let atEnd = true,
    observedWidth = scroll.clientWidth,
    observedHeight = scroll.clientHeight;
  /** @type {(() => boolean) | null} */
  let missedDetails = null;
  new ResizeObserver(() => {
    // The drawer or a narrow thread can hide every row from a metadata batch. Only
    // catch up when the same pane returns. Changing conversations renders its own rows.
    observedWidth = scroll.clientWidth;
    observedHeight = scroll.clientHeight;
    if (!observedHeight) {
      const current = stillOpen(state, { thread: true }),
        previous = state.detailsChanges;
      missedDetails = () =>
        current() && (!previous || previous !== state.detailsChanges || !!state.detailsRunning);
      return;
    }
    if (atEnd) scroll.scrollTop = scroll.scrollHeight;
    if (missedDetails?.() && pane.view(state)?.loaded) refreshShown(chat);
    missedDetails = null;
  }).observe(scroll);
  return () => {
    // WebKit can clamp scrollTop and dispatch scroll before ResizeObserver runs.
    // Keep the reader's previous intent until the new pane has actually been laid out.
    if (
      scroll.clientHeight !== observedHeight ||
      scroll.clientWidth !== observedWidth ||
      !observedHeight
    )
      return false;
    atEnd = scroll.scrollHeight - scroll.scrollTop - observedHeight <= 2;
    return true;
  };
}

// Scrolling a transcript to its end clears its new-arrivals count and hides the jump control,
// which shows again a screen or more above the end. Only history beyond the bounded metadata
// page can reveal a row that missed the last update.
const READER_SCROLL_MS = 1500;
/** @param {Chat} chat */
export function wireTranscriptScrolling(chat) {
  const { state } = chat;
  for (const [prefix, pane] of Object.entries(PANES)) {
    const scroll = $(pane.scroll),
      jump = $(pane.jump);
    const clearArrivals = () => {
      const view = pane.view(state);
      if (view) view.newCount = 0;
      setArrivalPill(jump, 0);
    };
    // The jump control glides to the end, at once under reduced motion. If a message lands while
    // it glides, it finishes at the new end.
    jump.addEventListener('click', () => {
      const smooth = !chat.motion.reduced;
      scrollToEnd(scroll, smooth);
      clearArrivals();
      if (smooth)
        scroll.addEventListener(
          'scrollend',
          () => {
            if (!nearBottom(scroll)) scrollToEnd(scroll, false);
          },
          { once: true },
        );
    });
    let readerAt = -Infinity;
    const reader = () => {
      readerAt = performance.now();
    };
    for (const type of ['wheel', 'touchmove', 'pointerdown', 'keydown'])
      scroll.addEventListener(type, reader, { passive: true });
    jump.addEventListener('click', reader);
    const recordPosition = observePaneSize(chat, pane, scroll);
    scroll.addEventListener(
      'scroll',
      () => {
        if (!recordPosition()) return;
        if (nearBottom(scroll)) clearArrivals();
        else setArrivalPill(jump, pane.view(state)?.newCount || 0, { away: farFromEnd(scroll) });
        if (prefix === 'main') rememberChannel(state);
        // Both panes share one batch. Include the root in case it is outside the loaded feed.
        const rows = state.feed.items.size + (state.branch ? state.branch.items.size + 1 : 0);
        if (rows > METADATA_BATCH_SIZE)
          refreshShown(chat, performance.now() - readerAt > READER_SCROLL_MS);
      },
      { passive: true },
    );
  }
}
