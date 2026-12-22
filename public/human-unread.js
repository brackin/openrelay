// @ts-check
// Browser-only human unread/seen state: opening a conversation marks its shown messages seen
// in browser_message_reads. Never writes agent receipts.
import { keepMessagePosition } from './chat-scroll.js';
import { el } from './dom.js';
import { unauthorized } from './api-client.js';

/**
 * @typedef {{ thread_id: string, unread_count: number, first_unread_message_id: string, first_unread_topic_id: string,
 *   first_unread_seq: number, latest_unread_seq: number }} UnreadConversation
 * @typedef {{ id: string, through: number, current: () => boolean }} OpenedTopic
 */

/**
 * Marks a message row new or not, with its screen-reader label, and returns the row's host: its
 * topic entry, if it has one. A reader entering at the unread boundary needs the sender and time,
 * even when the message follows the same person's earlier message.
 * @param {HTMLElement} element @param {boolean} isNew @param {boolean} boundary
 */
function markRow(element, isNew, boundary) {
  const host = element.closest('.topic-entry') || element;
  element.classList.toggle('is-new', isNew);
  host.classList.toggle('is-new', isNew);
  element.classList.toggle('is-unread-boundary', boundary);
  host.classList.toggle('is-unread-boundary', boundary);
  let label = element.querySelector('.new-message-label');
  if (isNew && !label) {
    label = el('span', 'sr-only new-message-label', 'New message. ');
    element.querySelector('.message-meta')?.prepend(label);
  }
  if (!isNew) label?.remove();
  return host;
}

// If the divider shares a line with a day or the thread's reply count,
// mark that line here so unrelated DOM updates don't have to find it.
/** @param {Element} list @param {Element | null} first */
function markUnreadLine(list, first) {
  const previous = first?.previousElementSibling;
  const day = previous?.matches('.message-day-divider') ? previous : null;
  const marked = list.querySelector('.message-day-divider.starts-unread');
  if (marked !== day) {
    marked?.classList.remove('starts-unread');
    day?.classList.add('starts-unread');
  }
  if (list.id === 'topic-messages')
    list.closest('.topic-scroll')?.classList.toggle('starts-unread', Boolean(first && !previous));
}

// Agent read receipts and inbox acknowledgments are separate.
/** @param {{ api: import('./api-client.js').Api, onChange: () => void, refreshInbox: () => Promise<boolean> }} options */
export function createHumanUnread({ api, onChange, refreshInbox }) {
  let enabled = false,
    generation = 0,
    revision = 0,
    queued = false,
    rotation = 0;
  /** @type {Promise<boolean> | null} */ let pending = null;
  /** @type {Promise<boolean> | null} */ let countAfterMark = null;
  /** @type {number | null} */ let retryTimer = null;
  /** @type {OpenedTopic | null} */ let topic = null;
  /** @type {Map<string, UnreadConversation>} */ let conversations = new Map();
  const unread = new Set(),
    arrival = new Set(),
    known = new Set();
  /** The message rows in root. @param {ParentNode} [root] */
  const messageRows = (root = document) => [
    .../** @type {NodeListOf<HTMLElement>} Rows are articles. */ (
      root.querySelectorAll('.message[data-message]')
    ),
  ];
  // Messages in the open conversation and thread. Hidden views have no layout.
  const shown = () => messageRows().filter((element) => element.getClientRects().length);
  // Marks one list's rows that arrived since the conversation opened, with a divider before the
  // first. The root and its replies each have a divider only when each contains new content.
  /** @param {Element} list */
  function decorateList(list) {
    list.querySelectorAll('.new-messages-divider').forEach((element) => element.remove());
    /** @type {Element | null} */ let first = null;
    for (const element of messageRows(list)) {
      const isNew = enabled && arrival.has(element.dataset.message),
        boundary = isNew && !first;
      const host = markRow(element, isNew, boundary);
      if (boundary) first = host;
    }
    markUnreadLine(list, first);
    if (first) first.before(el('div', 'new-messages-divider', 'New messages'));
  }
  function decorate() {
    keepMessagePosition(() => {
      for (const list of document.querySelectorAll('#messages,#topic-root,#topic-messages'))
        decorateList(list);
    });
  }
  /** @param {{ conversations: UnreadConversation[] }} result */
  function showSummary(result) {
    conversations = new Map(result.conversations.map((item) => [item.thread_id, item]));
    onChange();
  }
  // Whether shown messages, or an opened thread, are about to be marked read.
  const marking = () => !document.hidden && (Boolean(currentTopic()) || shownUnread().length > 0);
  /**
   * Applies an unread read to the rows, then to the sidebar unless something shown is about to be
   * marked read: showing it first would flash Jump to unread and the conversation's dot for a
   * moment while you read the very message it counts. Then the summary waits for the read after
   * the mark. Returns whether it waited.
   * @param {{ conversations: UnreadConversation[], unread_message_ids?: string[] }} result @param {string[]} ids
   */
  function apply(result, ids) {
    const current = new Set(result.unread_message_ids || []);
    for (const id of ids) {
      known.add(id);
      if (current.has(id)) {
        unread.add(id);
        arrival.add(id);
      } else unread.delete(id);
    }
    decorate();
    if (marking()) return true;
    showSummary(result);
    return false;
  }
  // The thread opened since the last mark, while it is still open.
  function currentTopic() {
    if (topic && !topic.current()) topic = null;
    return topic;
  }
  // Up to 100 shown messages known to be unread.
  const shownUnread = () =>
    [...new Set(shown().map((element) => element.dataset.message))]
      .filter((id) => unread.has(id))
      .slice(0, 100);
  // Shown messages count as seen while the page is visible; a hidden tab waits until it is shown.
  /** @param {number} token */
  async function markShown(token) {
    if (document.hidden) return false;
    let marked = false;
    const opened = currentTopic();
    if (opened) {
      await api('/browser/read', {
        method: 'POST',
        data: { topic_id: opened.id, through_seq: opened.through },
      });
      if (token !== generation) return false;
      if (topic === opened) topic = null;
      marked = true;
    }
    const ids = shownUnread();
    if (ids.length) {
      await api('/browser/read', { method: 'POST', data: { message_ids: ids } });
      if (token !== generation) return false;
      for (const id of ids) unread.delete(id);
      marked = true;
    }
    if (marked) {
      revision++;
      countAfterMark = refreshInbox();
    }
    return marked;
  }
  /**
   * Marks shown messages read, or, when nothing needed marking after all, shows the summary that
   * waited for it. Returns whether anything was marked.
   * @param {number} token @param {{ conversations: UnreadConversation[] }} result @param {boolean} held
   */
  async function markThenShow(token, result, held) {
    if (await markShown(token)) return true;
    if (held && token === generation) showSummary(result);
    return false;
  }
  /** @returns {Promise<boolean>} */
  async function refresh() {
    if (!enabled) return true;
    clearTimeout(retryTimer);
    if (pending) {
      queued = true;
      return pending;
    }
    const token = generation,
      before = revision;
    const all = [...new Set(messageRows().map((element) => element.dataset.message))],
      start = rotation % (all.length || 1);
    const ids = /** @type {string[]} Every row has data-message. */ (
      [
        ...new Set([
          ...shown().map((element) => element.dataset.message),
          ...all.filter((id) => !known.has(id)).slice(-40),
          ...all.slice(start),
          ...all.slice(0, start),
        ]),
      ].slice(0, 100)
    );
    rotation += 40;
    const run = (async () => {
      try {
        const result = await api(
          '/browser/unread' +
            (ids.length ? '?message_ids=' + ids.map(encodeURIComponent).join(',') : ''),
        );
        if (token !== generation) return false;
        if (before !== revision) {
          queued = true;
          return false;
        }
        // Marking changes the conversation summaries; read them again.
        if (await markThenShow(token, result, apply(result, ids))) queued = true;
        return true;
      } catch (error) {
        if (token === generation && !unauthorized(error) && error.status !== 404)
          retryTimer = setTimeout(() => {
            if (token === generation && !document.hidden) void refresh();
          }, 2000);
        return error.status === 404;
      }
    })();
    pending = run;
    try {
      return await run;
    } finally {
      if (pending === run) {
        pending = null;
        if (queued) {
          queued = false;
          void refresh();
        }
      }
    }
  }
  // A mark saved during this refresh already started the count. Join that request only, so
  // later updates and marks from other tabs still get their own fresh Inbox count.
  async function refreshAndCount() {
    const token = generation,
      before = revision,
      read = await refresh();
    if (token !== generation) return false;
    const count = await (before === revision ? refreshInbox() : countAfterMark);
    return read !== false && count !== false;
  }
  // After a render, mark newly shown messages already known to be unread, and look up shown ones
  // never checked: opening a conversation shows its cached rows, which can be checked just before
  // the fresh rows (with a message that arrived meanwhile) replace them.
  function rendered() {
    decorate();
    if (
      enabled &&
      !document.hidden &&
      (topic ||
        shown().some(
          (element) => unread.has(element.dataset.message) || !known.has(element.dataset.message),
        ))
    )
      void refresh();
  }
  // Other people's messages arriving live in an open conversation are new from the frame they
  // show in, so the divider and accent land with the row instead of moving it a moment later.
  // Whether they are unread still comes from the next unread read.
  /** @param {string[]} ids */
  function arrived(ids) {
    if (enabled) for (const id of ids) arrival.add(id);
  }
  // Opening a thread also marks its replies that are not loaded.
  /** @param {string} id @param {number} through @param {() => boolean} current */
  function openedTopic(id, through, current) {
    if (!enabled || !Number.isSafeInteger(through) || through < 1) return;
    topic = { id, through, current };
    void refresh();
  }
  // Choosing an Inbox item marks that message seen even before the next refresh.
  /** @param {string} id */
  async function markSeen(id) {
    if (!enabled) return;
    const token = generation;
    try {
      await api('/browser/read', { method: 'POST', data: { message_ids: [id] } });
      if (token !== generation) return;
      unread.delete(id);
      revision++;
      countAfterMark = refreshInbox();
      void refresh();
    } catch (error) {
      if (token === generation) unauthorized(error);
    }
  }
  function reset({ identity = false, human = enabled } = {}) {
    generation++;
    revision++;
    pending = null;
    countAfterMark = null;
    queued = false;
    topic = null;
    clearTimeout(retryTimer);
    unread.clear();
    arrival.clear();
    known.clear();
    enabled = human;
    if (identity) conversations.clear();
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) rendered();
  });
  return {
    refresh,
    refreshAndCount,
    rendered,
    arrived,
    reset,
    openedTopic,
    markSeen,
    conversations: () => conversations,
    enabled: () => enabled,
  };
}
