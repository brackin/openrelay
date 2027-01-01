// @ts-check
// Chat page state: the one state object, its types and constants, the pane table, and the fences
// that let late async work check it still belongs to the view that started it. Every chat module
// receives this state, with the page's services, as the Chat context passed to its functions.
/** @import { Draft, Message, Person, Thread } from '../types.js' */
/** @import { PagedHistory } from './paged-feed.js' */
/** @import { Api } from '../shared/api-client.js' */
import { emptyHistory } from './paged-feed.js';

export const PAGE_SIZE = 30;
export const CHANGE_INTERVAL = 2000;
export const METADATA_INTERVAL = 30000;
export const LIVE_RECONCILE_INTERVAL = 30000;
export const TEAM_THREAD_ID = 'thr_team';
/**
 * A transcript either follows its end or holds a row in place through a layout change.
 * @typedef {{ id: string | undefined, offset: number, scroll: number }} Anchor
 * @typedef {{ pinned: true } | { pinned: false, anchor: Anchor }} FeedPosition
 */
/**
 * The open conversation's transcript, and an open reply thread with its root message.
 * @typedef {PagedHistory & { threadId: string | null, members?: Person[], newCount?: number, statusRequest?: number }} Feed
 * @typedef {Partial<Message> & { id: string, seq: number }} TopicRoot A reply thread's first message, or a placeholder with its ID until it loads.
 * @typedef {PagedHistory & { root: TopicRoot, thread_id: string | null, channelPosition: FeedPosition | undefined,
 *   lastSeq?: number, replyCount?: number, newCount?: number }} Branch A reply thread; its root's `closed_at` says whether the owner closed it.
 */
/**
 * Where a link or notification asked to go once the page has loaded.
 * @typedef {{ agent: string, aboutTask: string | null }} AgentLink
 * @typedef {{ taskId?: string | null, view?: string | null, thread?: string | null, direct?: AgentLink, topic: string | null, message: string | null,
 *   replyFrom?: string | null, firstRequest?: boolean }} Pending
 * @typedef {Record<string, unknown>} Changes The /browser/changes counters. A changed counter means that part needs reading again.
 * @typedef {{ snapshot: Changes, force: boolean, metadataFresh: boolean, visible: boolean }} DetailRequest
 * @typedef {{ running?: boolean, changes?: Changes, pending?: DetailRequest, retry?: 'visible' | 'force' }} DetailLane
 * @typedef {'chat' | 'inbox' | 'tasks' | 'waiting'} ViewName The workspace shows a conversation, the Inbox, Tasks or what is waiting on the owner.
 * @typedef {keyof typeof PANES} PaneName
 * @typedef {Pick<Message, 'id' | 'thread_id'> & {seq:number|string, topic_root_id?:string|null}} MessageTarget
 */
/**
 * The agents working on a request, by conversation, as last read from /browser/working, on this
 * page's clock; whether that read has succeeded yet and the one
 * timer that ticks while any of them shows.
 * @typedef {{ threads: Map<string, import('./working-agents.js').WorkingAgent[]>, loaded: boolean,
 *   timer: number | null, requests?: number, changes?: Changes | null }} Working
 */
/**
 * A question someone asked the owner about a discussion, as /owner-questions lists it.
 * @typedef {import('../types.js').OwnerQuestion} OwnerQuestion
 * The open questions as last read for the signed-in person, the total, errors and pending resolutions.
 * @typedef {{ items: OwnerQuestion[], total: number, loaded: boolean, requests: number, error: string,
 *   resolving: Set<string> }} Questions
 * Where this page is in the edit history: the last edit applied (null until the first change
 * snapshot), the newest a snapshot reported, and whether a read of the edits is running.
 * @typedef {{ cursor: bigint | null, target: bigint, running: boolean, failedCursor?: bigint, retryAt?: number,
 *   reads: Set<Map<string, import('./chat-edits.js').Edit>> }} EditsLane
 */
/**
 * Page state for one signed-in identity, or for none. threads and sending are also read with the
 * selected conversation's key, which is null before one is chosen. transcripts keeps the rows of
 * the last few conversations left, by ID, to show at once when one opens again; they are a
 * preview only, replaced by the conversation's own load. draftGroups is absent for a single
 * array, null if splitting failed, or holds the last successful writes for this identity.
 * @typedef {{ me: Person | null, selected: string | null, view: ViewName, taskId: string | null, pickerLink: AgentLink | null,
 *   people: Map<string, Person>, threads: Map<string | null | undefined, Thread>,
 *   customChannels: Map<string,Thread>, channelVersion: number,
 *   teamError: string, threadPages: { next: string, hasMore: boolean }[],
 *   threadBusy: boolean, threadRefreshQueued: boolean, threadListDirty: boolean, feed: Feed, transcripts: Map<string, Element[]>, branch: Branch | null, pollPage: number,
 *   drafts: Map<string, Draft>, draftGroups?: { saved: Map<string, string>, retry: boolean } | null,
 *   sending: Set<string | null>, closingTopics: Set<string>,
 *   awaitingReplies: {target:string,seq:number,started:number,selection:number,root?:string}[],
 *   editor: import('../messages/message-editing.js').Editor | null, parkedEdits: Map<string, import('../messages/message-editing.js').Editor>,
 *   syncing: boolean, forceSync: boolean, changes: Changes | null,
 *   details: Map<string, DetailLane>, detailsRevision: number, metadataAt: number, retryDelay: number, retryAt: number,
 *   working: Working, questions: Questions, edits: EditsLane, ownBrowserReads: bigint }} IdentityState
 * The page's own state, which outlives identities.
 * @typedef {{ epoch: number, selection: number, branchSelection: number, pending: Pending | null, signIn: AbortController | null, changeQueued: boolean,
 *   syncRead: { controller: AbortController, interrupted: boolean, retry?: number } | null, lastReadRetry:number,
 *   liveTimer: number | null, rootStatusDirty: boolean, visibleDirty: boolean, presence: Map<string, import('../settings/agent-activity.js').Presence>, presenceAvailable: boolean,
 *   presenceObservedAt: string | null, presenceReceivedAt: number, activityRenderedAt: number,
 *   presencePending: { stale: boolean, retry: boolean } | null, presenceRequestedAt: number }} PageState
 * @typedef {PageState & IdentityState} ChatState
 */
/**
 * Calls that go up the module graph, which the page controller binds: a rendered row or preview
 * starts navigation or a send, a render or a list load asks for a sync, and any module reports an
 * error. A lower module calls these instead of importing a module that imports it.
 * @typedef {{
 *   handleError: (error: any) => void,
 *   scheduleLive: (delay: number) => void,
 *   selectConversation: (id: string) => Promise<void>,
 *   openTopic: (id: string, options?: { focus?: boolean }) => Promise<void>,
 *   openMessage: (target: { id: string, thread: string | null | undefined, known?: MessageTarget | null }) => Promise<void>,
 *   openDiscussion: (id: string) => Promise<void>,
 *   send: (prefix: PaneName) => Promise<void>,
 *   refreshComposerHints: () => void,
 *   refreshThreadState: () => Promise<boolean>,
 *   renderThreadState: (rootId: string) => void,
 *   applyEdits: (edits: import('./chat-edits.js').Edit[]) => void,
 * }} ChatActions
 */
/**
 * What every chat module shares, passed as the first argument of its functions: the state, the
 * page's services and the upward actions. The page controller makes one for the page's lifetime.
 * @typedef {{
 *   state: ChatState,
 *   api: Api,
 *   receipts: ReturnType<typeof import('../messages/read-receipts.js').createReadReceipts>,
 *   unread: import('../inbox/human-unread.js').HumanUnread,
 *   motion: import('./chat-motion.js').ChatMotion,
 *   reactions: import('../messages/message-reactions.js').MessageReactions,
 *   badge: ReturnType<typeof import('../inbox/inbox-badge.js').createInboxBadge>,
 *   inbox: import('../inbox/inbox.js').Inbox,
 *   tasks: import('../tasks/tasks.js').Tasks,
 *   taskCards: ReturnType<typeof import('../tasks/task-cards.js').createTaskCards>,
 *   liveUpdates: import('./live-updates.js').LiveUpdates,
 *   mentionComposers: Map<PaneName, import('../messages/message-mentions.js').MentionComposer>,
 *   messageSignatures: WeakMap<Element, readonly unknown[]>,
 *   actions: ChatActions,
 * }} Chat
 */

// The two transcripts: the open conversation ('main') and its reply thread ('topic'). Each has
// a composer whose elements are named after it, such as #topic-message, and a draft key.
export const PANES = {
  main: {
    list: '#messages',
    scroll: '#message-scroll',
    jump: '#jump-latest',
    row: '.topic-entry',
    action: 'Send',
    /** @param {ChatState} state @returns {Feed | Branch | null} */
    view: (state) => state.feed,
    /** @param {ChatState} state */
    context: (state) => state.feed.threadId,
    /** @param {ChatState} state */
    key: (state) => state.selected && 'thread:' + state.selected,
    /** @param {ChatState} state */
    thread: (state) => state.threads.get(state.selected),
  },
  topic: {
    list: '#topic-messages',
    scroll: '#topic-scroll',
    jump: '#jump-replies',
    row: '.message',
    action: 'Reply',
    /** @param {ChatState} state @returns {Feed | Branch | null} */
    view: (state) => state.branch,
    /** @param {ChatState} state */
    context: (state) =>
      /** @type {Branch} The topic pane renders an open reply thread. */ (state.branch).root.id,
    /** @param {ChatState} state */
    key: (state) => state.branch && 'topic:' + state.branch.root.id,
    /** @param {ChatState} state */
    thread: (state) => state.threads.get(state.branch?.thread_id),
  },
};
export const PANE_NAMES = /** @type {PaneName[]} The keys of PANES. */ (Object.keys(PANES));
/** Custom channels remain groups on the wire. Their IDs never belong to a DM or an ordinary group.
 * @param {string | null | undefined} id */
export function customChannel(id) {
  return Boolean(id?.startsWith('thr_channel_'));
}
/** @param {string | null | undefined} id */
export const isChannel = (id) => id === TEAM_THREAD_ID || customChannel(id);
/** @param {string | null} threadId @returns {Feed} */
export function emptyFeed(threadId) {
  return { threadId, ...emptyHistory() };
}
// Page state for one signed-in identity, or for none. Changing identity replaces all of it.
/** @param {Person | null} me @param {string | null} selected @returns {IdentityState} */
export function identityState(me, selected) {
  return {
    me,
    selected,
    view: 'chat',
    taskId: null,
    pickerLink: null,
    people: new Map(),
    threads: new Map(),
    customChannels: new Map(),
    channelVersion: 0,
    teamError: '',
    threadPages: [],
    threadBusy: false,
    threadRefreshQueued: false,
    threadListDirty: false,
    feed: emptyFeed(selected),
    transcripts: new Map(),
    branch: null,
    pollPage: 0,
    drafts: new Map(),
    draftGroups: undefined,
    sending: new Set(),
    awaitingReplies: [],
    closingTopics: new Set(),
    editor: null,
    parkedEdits: new Map(),
    syncing: false,
    forceSync: false,
    changes: null,
    details: new Map(),
    detailsRevision: 0,
    metadataAt: 0,
    retryDelay: CHANGE_INTERVAL,
    retryAt: 0,
    working: { threads: new Map(), loaded: false, timer: null },
    questions: {
      items: [],
      total: 0,
      loaded: false,
      requests: 0,
      error: '',
      resolving: new Set(),
    },
    edits: { cursor: null, target: 0n, running: false, reads: new Set() },
    ownBrowserReads: 0n,
  };
}
// The page's state before anyone signs in. The object lives as long as the page: changing
// identity assigns new identity fields to it rather than replacing it.
/** @returns {ChatState} */
export function createChatState() {
  return {
    epoch: 0,
    selection: 0,
    branchSelection: 0,
    pending: null,
    signIn: null,
    changeQueued: false,
    syncRead: null,
    lastReadRetry: -Infinity,
    liveTimer: null,
    rootStatusDirty: false,
    visibleDirty: false,
    presence: new Map(),
    presenceAvailable: false,
    presenceObservedAt: null,
    presenceReceivedAt: 0,
    activityRenderedAt: 0,
    presencePending: null,
    presenceRequestedAt: 0,
    ...identityState(null, null),
  };
}
/** @param {ChatState} state */
export function viewingChat(state) {
  return state.view === 'chat';
}
// Agent links carry only identifiers. Do not mix in a task view, message jump or setup flag.
/** @param {URLSearchParams} params */
export function agentRoute(params) {
  const agent = params.get('dm');
  if (agent)
    return { direct: { agent, aboutTask: params.get('aboutTask') }, topic: null, message: null };
}
// A setup link may arrive on first load or as a hash change in an open chat.
/** @param {URLSearchParams} params */
export function messageRoute(params) {
  return {
    topic: params.get('topic'),
    message: params.get('message'),
    replyFrom: params.get('replyFrom'),
    firstRequest: params.get('firstRequest') === '1',
  };
}
// A hidden or offline page waits to sync until it is shown and online again.
export function paused() {
  return document.hidden || navigator.onLine === false;
}
// A check that the identity and conversation, and with thread also the reply thread, are still
// those open when it was made.
/** @param {ChatState} state */
export function stillOpen(state, { thread = false } = {}) {
  const epoch = state.epoch,
    selection = state.selection,
    branchSelection = state.branchSelection;
  return () =>
    epoch === state.epoch &&
    selection === state.selection &&
    (!thread || branchSelection === state.branchSelection);
}

// A healthy stream can lose one change. A DM ends its watch on a reply
// from the other person. A group can have several responders, so keep
// checking less often after the first reply or while a slow turn finishes.
const FOLLOW_UP_INTERVAL = 5000;
/** @param {ChatState} state @param {string} id @param {{seq:number, delay:number}} watch */
function topicInterval(state, id, { seq, delay }) {
  const branch = state.branch?.root.id === id ? state.branch : null;
  const root = branch ? branch.root : state.feed.items.get(id);
  if (root?.closed_at) return;
  const latest = branch ? branch.latestSeq : root?.last_seq;
  return latest && latest > seq ? FOLLOW_UP_INTERVAL : delay;
}
// Scan the transcript at most once for all pending DMs. A late answer
// to one request leaves the others active. Older clients also send plain
// messages without a link, which still answer earlier sends as a group.
/** @param {ChatState} state */
function retireAnsweredDMs(state) {
  const pending = state.awaitingReplies.filter(
    (sent) => !sent.root && sent.selection === state.selection,
  );
  if (!pending.length) return;
  const first = Math.min(...pending.map((sent) => sent.seq));
  if (state.feed.latestSeq <= first) return;
  const unanswered = new Set(pending.map((sent) => sent.target));
  let unlinked = 0;
  for (const message of state.feed.items.values()) {
    if (message.seq <= first || message.sender_id === state.me?.id) continue;
    if (message.reply_to) unanswered.delete(message.reply_to);
    else unlinked = Math.max(unlinked, message.seq);
  }
  state.awaitingReplies = state.awaitingReplies.filter(
    (sent) => sent.root || (sent.seq > unlinked && unanswered.has(sent.target)),
  );
}
/** @param {ChatState} state @param {ChatState['awaitingReplies'][number]} sent @param {number} now */
function replyInterval(state, sent, now) {
  const age = now - sent.started;
  if (!viewingChat(state) || sent.selection !== state.selection || age >= 120000) return;
  const delay = age >= 45000 ? FOLLOW_UP_INTERVAL : age < 1500 ? 600 : CHANGE_INTERVAL;
  if (sent.root) return topicInterval(state, sent.root, { seq: sent.seq, delay });
  return delay;
}
/** @param {Chat} chat */
export function liveInterval({ liveUpdates, state }) {
  const now = performance.now();
  let interval = LIVE_RECONCILE_INTERVAL;
  retireAnsweredDMs(state);
  state.awaitingReplies = state.awaitingReplies.filter((sent) => {
    const delay = replyInterval(state, sent, now);
    if (!delay) return false;
    interval = Math.min(interval, delay);
    return true;
  });
  return liveUpdates.status().healthy ? interval : CHANGE_INTERVAL;
}

// One queued change may take over a transiently failed snapshot. Keep the
// normal exponential backoff if that attempt fails too. Rate limits and the
// server's Retry-After also apply to new hints and focus events.
/** @param {ChatState} state @param {import('../shared/api-client.js').ApiError} error */
export function failedSyncDelay(state, error) {
  const first = state.retryDelay === CHANGE_INTERVAL;
  state.retryDelay = Math.min(Math.max(state.retryDelay * 2, 4000), 30000);
  if (error.retryAfter !== undefined || error.status === 429) {
    state.retryAt = Math.max(Date.now() + state.retryDelay, error.retryAfter ?? 0);
  } else if (first && state.changeQueued && state.feed.loaded && error.status === 503) {
    return 0;
  }
  return state.retryDelay;
}

// Each refresh lane compares against its own last successful snapshot.
/** @param {Changes | null | undefined} previous @param {Changes} snapshot @param {boolean} force */
export function changesSince(previous, snapshot, force) {
  /** @param {...string} keys */
  return (...keys) => force || !previous || keys.some((key) => snapshot[key] !== previous[key]);
}
// Ignore the SSE echo of this tab's own POST /browser/read; another tab's mark has a higher cursor.
/** @param {ChatState} state @param {Changes} snapshot */
export function hasExternalBrowserRead(state, snapshot) {
  const value = snapshot.browser_reads;
  return typeof value === 'string' && /^\d+$/.test(value) && BigInt(value) > state.ownBrowserReads;
}
