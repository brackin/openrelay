// @ts-check
// Rendering the two transcripts: the open conversation (with its heading) and the open reply
// thread (with its root message and reply count). A render reuses unchanged rows, shows an
// unconfirmed send as a pending row, keeps the reader's place and counts new arrivals, then asks
// for the receipts, reactions, unread marks and task cards of what it shows.
/** @import { Message } from '../types.js' */
/** @import { Branch, Chat, ChatState, Feed, FeedPosition, PaneName } from './chat-state.js' */
import { hasTranscriptInteraction } from './chat-motion.js';
import { messageGrouping, pendingMessage, setArrivalPill } from './chat-feedback.js';
import { $, el, reconcileChildren } from '../shared/dom.js';
import { CHANGE_INTERVAL, PANES, customChannel, sharedChannel, viewingChat } from './chat-state.js';
import {
  canCompose,
  contentPreview,
  contentText,
  members,
  personName,
  plural,
  recipients,
  selectedThread,
  timeElement,
  title,
} from './chat-people.js';
import { renderMessageMedia } from '../messages/message-media.js';
import { personAvatar } from './chat-presence.js';
import { draft } from './chat-drafts.js';
import { renderThreadClosing } from './thread-closing.js';
import { renderQuestionBanners } from '../inbox/owner-questions.js';
import { part, renderComposer } from './chat-composer.js';
import {
  farFromEnd,
  finishScroll,
  nearBottom,
  readAnchor,
  rememberChannel,
} from './chat-scroll.js';
import {
  endPreview,
  focusMark,
  messageRow,
  paintEmpty,
  restoreFocus,
  setHistoryStatus,
} from './chat-dom.js';
import { paintWorkingHeading, renderWorking, renderWorkingLine } from './chat-working.js';
import {
  dayDivider,
  groupedView,
  messageDay,
  messageView,
  updateTopicActions,
} from './chat-messages.js';

/**
 * A transcript to render: the open conversation's feed, or the open reply thread. row builds or
 * reuses a message's row; chrome updates the pane's other parts before the scroll settles.
 * @typedef {(message: Message, existing: HTMLElement | undefined, grouping: ReturnType<typeof messageGrouping>) => HTMLElement} RowView
 * @typedef {{ prefix: 'main', view: Feed, row: RowView, chrome: (preview: boolean) => void }
 *   | { prefix: 'topic', view: Branch, row: RowView, chrome: (preview: boolean) => void }} TranscriptPane
 * A position captured before a layout change replaces the transcript's current place.
 * @typedef {{ pin?: boolean, added?: boolean, position?: FeedPosition | null, pendingOnly?: boolean }} RenderOptions
 */

// The conversation's kind as its heading names it.
/** @param {import('../types.js').Thread} thread */
function kindLabel(thread) {
  if (customChannel(thread.id)) return 'Channel';
  return sharedChannel(thread.id)
    ? 'Shared channel'
    : thread.kind === 'direct'
      ? 'Direct message'
      : 'Group chat';
}
// A conversation the page does not know yet has a blank heading while it loads, never another
// conversation's, and no composer until its kind says whether one may send.
export function blankHeading() {
  for (const id of ['#thread-title', '#thread-members', '#thread-kind', '#thread-summary'])
    $(id).textContent = '';
  $('#channel-options').hidden = true;
  $('#thread-avatars').replaceChildren();
  $('#thread-member-count').textContent = '';
  $('#main-composer').hidden = true;
  $('#observer-note').hidden = true;
}
/** @param {ChatState} state */
const unknownSelection = (state) =>
  Boolean(state.selected) &&
  !state.threads.has(state.selected) &&
  state.selected !== state.team?.id;
// The open conversation's heading and main composer. While it loads, the composer stays in place
// and ready, so nothing jumps when its messages arrive; the observer note waits.
/** @param {Chat} chat */
export function renderHeading(chat, { loading = false } = {}) {
  const { state } = chat;
  if (unknownSelection(state)) {
    blankHeading();
    return;
  }
  const thread = selectedThread(state);
  if (!thread) return;
  const channel = sharedChannel(thread.id) || customChannel(thread.id),
    label = title(state, thread);
  const participants = members(thread),
    names = participants.map((p) => p.name),
    count = plural(participants.length, 'member', 'members');
  $('#channel-options').hidden = !customChannel(thread.id);
  $('#thread-title').textContent = label;
  $('#thread-title').classList.toggle('is-channel', Boolean(channel));
  $('#thread-members').textContent = names.join(' · ');
  $('#thread-kind').textContent = kindLabel(thread);
  // A phone shows "4 members · Shared channel" under the title in place of the chip and stack.
  $('#thread-summary').textContent = count + ' · ' + kindLabel(thread);
  $('#thread-avatars').replaceChildren(
    ...participants.slice(0, 4).map((person) => personAvatar(state, person.id)),
  );
  $('#thread-people').title = names.join(', ');
  $('#thread-member-count').textContent = String(participants.length);
  $('#thread-member-count').setAttribute('aria-label', count);
  $('#main-composer').hidden = !canCompose(state, thread);
  $('#observer-note').hidden = loading || canCompose(state, thread);
  $('#main-message-label').textContent = channel ? 'Message ' + label : 'Send a message';
  $('textarea#main-message').placeholder = channel ? 'Message #' + label : 'Write a message…';
  paintWorkingHeading(chat);
  renderQuestionBanners(chat);
  if (viewingChat(state)) document.title = label + ' · Relay';
  renderComposer(chat, 'main');
}
// The pane's unconfirmed send, as the message it will become: sent by me now, in this
// conversation, after the last message. Null once the transcript holds the message it saved.
/**
 * @param {ChatState} state @param {PaneName} prefix
 * @param {{ messages: Message[], existing: HTMLElement | null }} transcript
 */
function pendingSend(state, prefix, { messages, existing }) {
  const attempt = draft(state, prefix).attempt,
    me = state.me;
  if (
    !attempt ||
    !me ||
    messages.some(
      (message) => message.sender_id === me.id && message.idempotency_key === attempt.key,
    )
  )
    return null;
  // A row already showing keeps the time it first showed.
  const shown = existing?.querySelector(`[data-send-key="${CSS.escape(attempt.key)}"] time`);
  /** @type {Message} */
  const message = /** @type {Message} Only what grouping, dividers and the row read. */ ({
    id: '',
    seq: Number.MAX_SAFE_INTEGER,
    thread_id: attempt.data.thread_id,
    sender_id: me.id,
    type: 'text',
    content: attempt.data.content,
    created_at: /** @type {HTMLTimeElement | null} */ (shown)?.dateTime || new Date().toISOString(),
  });
  return { attempt, message };
}
// The pending send's row with Retry, grouped with the message before it like the saved row.
/**
 * @param {Chat} chat @param {PaneName} prefix
 * @param {{ attempt: import('../types.js').SendAttempt, message: Message, previous: Message | null,
 *   existing: HTMLElement | null }} pending
 */
function sendPreview(chat, prefix, { attempt, message, previous, existing }) {
  const { state } = chat,
    me = /** @type {import('../types.js').Person} pendingSend checked it. */ (state.me);
  part(prefix, 'send-error').hidden = true;
  const head = [el('strong', '', me.name), timeElement(message.created_at)];
  return pendingMessage({
    attempt,
    busy: state.sending.has(PANES[prefix].key(state)),
    head,
    avatar: personAvatar(state, me.id),
    content: renderMessageMedia(message, contentText(message)),
    existing,
    entry: prefix === 'main',
    grouping: messageGrouping(message, previous),
    retry: () => {
      if (draft(state, prefix).attempt?.key === attempt.key) void chat.actions.send(prefix);
    },
  });
}
// A pane's current children of one kind, by message ID or by day, to reuse.
/** @param {Element} list @param {string} selector @param {'message' | 'day'} key */
function childrenBy(list, selector, key) {
  return new Map(
    [
      .../** @type {NodeListOf<HTMLElement>} Rows and dividers are HTML elements. */ (
        list.querySelectorAll(':scope > ' + selector)
      ),
    ].map((element) => [element.dataset[key], element]),
  );
}
// The pending send's row in a list: its entry in the conversation pane, else the row itself.
/** @param {Element} list */
function pendingRow(list) {
  const row = /** @type {HTMLElement | null} */ (list.querySelector('[data-send-key]'));
  return row?.parentElement === list
    ? row
    : /** @type {HTMLElement | null} */ (row?.parentElement || null);
}
// The transcript's rows in seq order with a day divider where a day starts, then the pending
// send; how many of other people's messages had no row yet; and my latest message's ID.
/**
 * @param {Chat} chat @param {TranscriptPane} pane
 * @param {{ list: Element, messages: Message[], pending: ReturnType<typeof pendingSend> }} transcript
 */
function transcriptRows(chat, { prefix, view, row }, { list, messages, pending }) {
  const { state } = chat;
  const rows = childrenBy(list, PANES[prefix].row, 'message');
  const dividers = childrenBy(list, '.message-day-divider', 'day');
  /** @type {HTMLElement[]} */
  const desired = [];
  const fresh = messages.filter(
    (message) => !rows.has(message.id) && message.sender_id !== state.me?.id,
  );
  /** @type {Message | null} */
  let previous = null;
  for (const message of messages) {
    const divider = dayDivider(
      message,
      previous || view.root,
      dividers.get(messageDay(message.created_at)),
    );
    if (divider) desired.push(divider);
    desired.push(row(message, rows.get(message.id), messageGrouping(message, previous)));
    previous = message;
  }
  /** @type {HTMLElement | null} */ let preview = null;
  if (pending) {
    const divider = dayDivider(
      pending.message,
      previous || view.root,
      dividers.get(messageDay(pending.message.created_at)),
    );
    if (divider) desired.push(divider);
    preview = sendPreview(chat, prefix, { ...pending, previous, existing: pendingRow(list) });
    desired.push(preview);
  }
  const mine = messages.filter((message) => message.sender_id === state.me?.id).pop();
  return { desired, fresh, preview, mine: mine?.id };
}
// The saved message, my latest, that replaced the pending row shown before this render, and how
// far that row's entrance had run.
/**
 * @param {Chat} chat @param {HTMLElement | null} before
 * @param {{ messages: Message[], mine: string | undefined }} transcript
 */
function savedSend(chat, before, { messages, mine }) {
  const row = /** @type {HTMLElement | null} Rows are HTML elements. */ (
      before?.querySelector('[data-send-key]') || before
    ),
    key = row?.dataset.sendKey,
    saved = messages.find(
      (message) => key && message.idempotency_key === key && message.id === mine,
    );
  return saved ? { id: saved.id, entered: chat.motion.entering(row) } : null;
}
// Where the reader is: pinned to the end, or at the first row in view.
/** @param {Element} scroll @param {PaneName} prefix @param {RenderOptions} options */
function readPlace(scroll, prefix, { pin, position }) {
  const pinned =
    position?.pinned ?? (pin || (nearBottom(scroll) && !hasTranscriptInteraction(scroll)));
  return { pinned, anchor: position?.anchor || readAnchor(scroll, PANES[prefix].row) };
}
// Arrivals from others that the reader has not scrolled down to, counted until they reach the end.
/** @param {Feed | Branch} view @param {{ pinned: boolean, added: boolean, fresh: number }} arrivals */
function countArrivals(view, { pinned, added, fresh }) {
  view.newCount = pinned ? 0 : (view.newCount || 0) + (added ? fresh : 0);
}
// My latest message keeps its receipt in view; the others show theirs on hover or focus.
/** @param {Element} list @param {string | undefined} id */
function markOwnLatest(list, id) {
  for (const element of list.querySelectorAll('.message.is-own-latest'))
    if (/** @type {HTMLElement} */ (element).dataset.message !== id)
      element.classList.remove('is-own-latest');
  if (id) messageRow(list, id, '.message')?.classList.add('is-own-latest');
}
// After the scroll settles: the channel's place, the jump control, arrival motion (a new pending
// send enters, its saved row only firms up) and draft recovery.
/**
 * @param {Chat} chat @param {PaneName} prefix
 * @param {{ list: HTMLElement, added: boolean, entered: HTMLElement | null,
 *   settled: ReturnType<typeof savedSend> }} rendered
 */
function settleTranscript(chat, prefix, { list, added, entered, settled }) {
  const { state } = chat,
    view = /** @type {Feed | Branch} A rendered pane has its view. */ (PANES[prefix].view(state));
  if (prefix === 'main') rememberChannel(state);
  setArrivalPill($(PANES[prefix].jump), view.newCount || 0, {
    away: farFromEnd($(PANES[prefix].scroll)),
  });
  chat.motion.messages(list, { context: PANES[prefix].context(state), animate: added, settled });
  if (entered) chat.motion.enter(entered.querySelector('[data-send-key]') || entered);
  if (prefix === 'main') chat.directDrafts.refresh();
}
// Renders a transcript in seq order (day dividers, a row per message, then the pending send)
// and keeps the reader's place. Arrivals from others are marked new as they appear, so the
// unread divider never moves rows after they show.
/** @param {Chat} chat @param {TranscriptPane} pane @param {RenderOptions} options */
function renderTranscript(chat, pane, { pin, added = false, position, pendingOnly }) {
  const { prefix, view } = pane,
    list = $(PANES[prefix].list),
    scroll = $(PANES[prefix].scroll),
    jump = $(PANES[prefix].jump);
  // Appending a local preview at the end reveals no saved rows. Pinning a reader who
  // scrolled away can bring other messages into view, so keep that metadata refresh.
  const previewAtEnd =
    pendingOnly && scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 2;
  const { pinned, anchor } = readPlace(scroll, prefix, { pin, position }),
    focus = focusMark(list);
  const messages = [...view.items.values()].sort((a, b) => a.seq - b.seq);
  const before = pendingRow(list),
    pending = pendingSend(chat.state, prefix, { messages, existing: before });
  const { desired, fresh, preview, mine } = transcriptRows(chat, pane, {
    list,
    messages,
    pending,
  });
  const settled = savedSend(chat, before, { messages, mine });
  reconcileChildren(list, desired);
  pane.chrome(Boolean(preview));
  // Who is working shows under the pane's last message, inside this render's place.
  renderWorkingLine(chat, prefix);
  restoreFocus(list, focus);
  markOwnLatest(list, mine);
  countArrivals(view, { pinned, added, fresh: fresh.length });
  if (added) chat.unread.arrived(fresh.map((message) => message.id));
  chat.unread.rendered();
  if (!position || scroll.getClientRects().length) finishScroll(scroll, anchor, { pinned, jump });
  settleTranscript(chat, prefix, {
    list,
    added,
    entered: preview && preview !== before ? preview : null,
    settled,
  });
  if (!chat.state.syncing && !previewAtEnd) void refreshVisibleMetadata(chat);
}
// A channel row: the message, and below it the reply button, which a DM has none of.
/**
 * @param {Chat} chat @param {Message} message
 * @param {{ entry: HTMLElement | undefined, grouping: ReturnType<typeof messageGrouping>, direct: boolean }} row
 */
function feedRow(chat, message, { entry, grouping, direct }) {
  if (!entry) {
    entry = el('article', 'topic-entry');
    entry.dataset.message = message.id;
    if (!direct) entry.append(el('div', 'topic-actions'));
  }
  entry.classList.toggle('is-open', !direct && chat.state.branch?.root.id === message.id);
  entry.classList.toggle('is-continuation', grouping.continuation);
  const previousMessage = /** @type {HTMLElement | null} Rows are HTML elements. */ (
      entry.querySelector(':scope > .message')
    ),
    rendered = groupedView(chat, message, { existing: previousMessage, ...grouping });
  if (rendered !== previousMessage) {
    previousMessage?.remove();
    entry.prepend(rendered);
    // Membership changes replace the message and its toolbar together.
    if (!direct)
      entry.classList.toggle(
        'has-reaction-tools',
        Boolean(rendered.querySelector('.reaction-tools')),
      );
  }
  if (!direct) updateTopicActions(chat, entry, message);
  return entry;
}
/** @param {Chat} chat @param {RenderOptions} [options] */
export function renderFeed(chat, options = {}) {
  const { state } = chat,
    feed = state.feed;
  if (!state.me || !viewingChat(state) || feed.threadId !== state.selected) return;
  const direct = state.threads.get(feed.threadId)?.kind === 'direct';
  renderTranscript(
    chat,
    {
      prefix: 'main',
      view: feed,
      row: (message, entry, grouping) => feedRow(chat, message, { entry, grouping, direct }),
      chrome: (preview) => {
        if (feed.loaded) endPreview();
        const empty = feed.items.size === 0 && !preview && feed.loaded,
          thread = selectedThread(state);
        $('#message-empty').hidden = !empty;
        if (empty && thread)
          paintEmpty({
            kind: sharedChannel(thread.id)
              ? 'channel'
              : customChannel(thread.id)
                ? 'custom'
                : direct
                  ? 'direct'
                  : 'group',
            label: title(state, thread),
            canSend: canCompose(state, thread),
            faces: recipients(state, thread)
              .filter((person) => person.active !== false)
              .slice(0, 3)
              .map((person) => personAvatar(state, person.id)),
          });
        $('#more-messages').hidden = !feed.hasOlder;
        setHistoryStatus(feed.loaded ? '' : 'Loading messages…', !feed.loaded);
      },
    },
    options,
  );
}
// The reply thread's panel around its replies: its conversation, root message, reply count,
// history status and composer.
/** @param {Chat} chat @param {Branch} branch */
function renderBranchChrome(chat, branch) {
  const { state } = chat;
  const thread = selectedThread(state, 'topic'),
    conversationTitle = title(state, thread),
    writable = canCompose(state, thread);
  $('#topic-channel').textContent = 'In ' + conversationTitle;
  $('#topic-back-label').textContent = 'Back to ' + conversationTitle;
  $('#close-topic').title = 'Back to ' + conversationTitle;
  $('#topic-context-name').textContent = personName(state, branch.root.sender_id);
  $('#topic-context-text').textContent = contentPreview(branch.root).slice(0, 180);
  $('button#topic-context').disabled = !branch.loaded;
  const rootDivider = dayDivider(branch.root, null, $('#topic-root .message-day-divider'));
  reconcileChildren(
    $('#topic-root'),
    /** @type {HTMLElement[]} Without the missing divider. */ (
      [
        rootDivider,
        messageView(
          chat,
          /** @type {Message} The root shows what has loaded of it. */ (branch.root),
          $('#topic-root').querySelector('.message'),
        ),
      ].filter(Boolean)
    ),
  );
  renderReplyCount(state);
  $('#more-replies').hidden = !branch.hasOlder;
  $('#topic-history-status').textContent = branch.loaded
    ? branch.items.size
      ? ''
      : 'No replies yet.'
    : 'Loading replies…';
  $('#topic-composer').hidden = !renderThreadClosing(chat, writable);
  $('#topic-observer-note').hidden = writable || Boolean(branch.root.closed_at);
  renderComposer(chat, 'topic');
  renderQuestionBanners(chat);
}
/** @param {Chat} chat @param {RenderOptions} [options] */
export function renderBranch(chat, options = {}) {
  const branch = chat.state.branch;
  if (!branch) return;
  renderTranscript(
    chat,
    {
      prefix: 'topic',
      view: branch,
      row: (message, existing, grouping) => groupedView(chat, message, { existing, ...grouping }),
      chrome: () => renderBranchChrome(chat, branch),
    },
    options,
  );
  // A reply shown here ends its agent's line in the conversation.
  renderWorking(chat);
}
// Renders the pane's transcript: the open conversation's, or the open reply thread's.
/** @param {Chat} chat @param {PaneName} prefix @param {RenderOptions} [options] */
export function renderPane(chat, prefix, options) {
  if (prefix === 'main') renderFeed(chat, options);
  else renderBranch(chat, options);
}
// The reply count: the channel's count once known, else the replies loaded, with + while older
// ones remain.
/** @param {ChatState} state */
export function renderReplyCount(state) {
  const branch = state.branch;
  if (!branch) return;
  const total = state.feed.items.get(branch.root.id)?.reply_count ?? branch.replyCount,
    count = branch.items.size;
  $('#topic-reply-count').textContent =
    `${total ?? count + (branch.hasOlder ? '+' : '')} ${total === 1 || (total === undefined && count === 1 && !branch.hasOlder) ? 'reply' : 'replies'}`;
}
/** @param {Chat} chat */
async function refreshVisibleMetadata(chat) {
  const { state, receipts, reactions, unread, taskCards } = chat;
  const epoch = state.epoch;
  const results = await Promise.all([
    receipts.refresh(),
    reactions.refresh(),
    unread.refresh(),
    taskCards.refresh(),
  ]);
  if (epoch !== state.epoch || !results.some((result) => result === false)) return;
  // Navigation can render outside the main refresh. A failed lookup still
  // needs its short retry rather than waiting for the next healthy-stream check.
  state.rootStatusDirty = true;
  if (!state.syncing) chat.actions.scheduleLive(CHANGE_INTERVAL);
}
