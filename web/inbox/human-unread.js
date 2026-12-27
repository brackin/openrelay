// @ts-check
// Browser-only human unread/seen state: opening a conversation marks its shown messages seen
// in browser_message_reads. Never writes agent receipts.
import { rotatingIds } from '../messages/message-metadata.js';
import { keepMessagePosition } from '../chat/chat-scroll.js';
import { $$, el } from '../shared/dom.js';
import { unauthorized } from '../shared/api-client.js';

/**
 * @typedef {import('../types.js').UnreadConversation} UnreadConversation
 * @typedef {{ conversations:UnreadConversation[], unread_message_ids:string[] }} UnreadPage
 * @typedef {import('../chat/chat-state.js').Branch} Branch
 * @typedef {{ id: string, through: number, current: () => boolean, replies: Branch['items'] }} OpenedTopic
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

/** The message rows in root. @param {ParentNode} [root] */
const messageRows = (root = document) => [...$$('.message[data-message]', root)];

// messageRows only returns elements carrying data-message.
/** @param {HTMLElement} row */
const messageId = (row) => /** @type {string} */ (row.dataset.message);
/** @param {Element} row */
const visible = (row) => row.getClientRects().length > 0;

export class HumanUnread {
  enabled = false;
  generation = 0;
  revision = 0;
  queued = false;
  rotation = 0;
  /** @type {Promise<boolean> | null} */ pending = null;
  /** @type {Promise<boolean> | null} */ countAfterMark = null;
  /** @type {number | null} */ retryTimer = null;
  /** @type {OpenedTopic | null} */ topic = null;
  /** @type {Map<string, UnreadConversation>} */ conversations = new Map();

  /** @type {Set<string>} */ unread = new Set();
  /** @type {Set<string>} */ arrival = new Set();
  /** @type {Set<string>} */ known = new Set();

  /** @param {{ api: import('../shared/api-client.js').Api, onChange: () => void, refreshInbox: () => Promise<boolean>, onMarked?: (cursor: string, topic: boolean) => void }} options */
  constructor(options) {
    this.options = options;
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) this.rendered();
    });
  }

  reset({ identity = false, human = this.enabled } = {}) {
    this.generation++;
    this.pending = null;
    this.countAfterMark = null;
    this.topic = null;
    this.queued = false;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.unread.clear();
    this.arrival.clear();
    this.known.clear();
    this.enabled = human;
    if (identity) this.conversations.clear();
  }

  // Marks one list's rows that arrived since the conversation opened, with a divider before the
  // first. The root and its replies each have a divider only when each contains new content.
  /** @param {Element} list */
  decorateList(list) {
    list.querySelectorAll('.new-messages-divider').forEach((element) => element.remove());
    /** @type {Element | null} */ let first = null;
    for (const element of messageRows(list)) {
      const isNew = this.enabled && this.arrival.has(messageId(element)),
        boundary = isNew && !first;
      const host = markRow(element, isNew, boundary);
      if (boundary) first = host;
    }
    markUnreadLine(list, first);
    if (first) first.before(el('div', 'new-messages-divider', 'New messages'));
  }
  decorate() {
    keepMessagePosition(() => {
      for (const list of document.querySelectorAll('#messages,#topic-root,#topic-messages'))
        this.decorateList(list);
    });
  }

  rendered() {
    this.decorate();
    if (!this.enabled || document.hidden) return;
    if (
      this.topic ||
      messageRows().some(
        (row) =>
          visible(row) && (this.unread.has(messageId(row)) || !this.known.has(messageId(row))),
      )
    )
      void this.refresh();
  }
  // Keep the new-message divider for the life of the conversation even after
  // the visible rows are marked seen.
  /** @param {Iterable<string>} ids */
  arrived(ids) {
    if (this.enabled) for (const id of ids) this.arrival.add(id);
  }
  // Register this before the first render. Opening a thread also covers replies on older pages.
  /** @param {Branch} branch @param {() => boolean} current */
  openedTopic(branch, current) {
    const through = Number(branch.lastSeq || branch.latestSeq);
    this.topic =
      this.enabled && Number.isSafeInteger(through) && through > branch.root.seq
        ? { id: branch.root.id, through, current, replies: branch.items }
        : null;
  }

  // Prioritize visible messages, then unfamiliar rows, then rotate through the
  // rest. Query the document once per snapshot.
  snapshotIds() {
    const rows = messageRows();
    const all = [...new Set(rows.map(messageId))];
    const priority = [
      ...rows.filter(visible).map(messageId),
      ...all.filter((id) => !this.known.has(id)).slice(-40),
    ];
    const ids = rotatingIds(all, priority, { rotation: this.rotation, limit: 100 });
    this.rotation += 40;
    return ids;
  }

  /** @param {any} error @param {number} token */
  readFailed(error, token) {
    if (token !== this.generation || unauthorized(error)) return;
    if (!this.retryTimer)
      console.warn(
        JSON.stringify({ code: 'browser_read_sync_failed', status: error.status ?? null }),
      );
    if (error.status === 404 || error.code === 'identity_changed') return;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      if (token === this.generation && !document.hidden) void this.refresh();
    }, 2000);
  }

  async refresh() {
    if (!this.enabled) return true;
    clearTimeout(this.retryTimer);
    if (this.pending) {
      this.queued = true;
      return this.pending;
    }
    const work = this.read(this.generation);
    this.pending = work;
    try {
      return await work;
    } finally {
      if (this.pending === work) {
        this.pending = null;
        if (this.queued) {
          this.queued = false;
          void this.refresh();
        }
      }
    }
  }

  /** @param {number} token */
  async read(token) {
    // A channel-only snapshot cannot mark a thread opened while this read was in flight.
    const { revision, topic } = this;
    const ids = this.snapshotIds();
    try {
      /** @type {UnreadPage} */
      const result = await this.options.api(
        '/browser/unread' +
          (ids.length ? '?message_ids=' + ids.map(encodeURIComponent).join(',') : ''),
      );
      if (token !== this.generation) return false;
      if (revision !== this.revision) {
        this.queued = true;
        return false;
      }

      this.apply(result, ids);
      // Publishing pre-mark counts would briefly flash a dot for messages
      // already on screen. A write always queues a fresh summary instead.
      if (!(await this.markShown(token, topic)) && token === this.generation) {
        this.conversations = new Map(result.conversations.map((item) => [item.thread_id, item]));
        this.options.onChange();
      }
      this.retryTimer = null;
      return true;
    } catch (error) {
      this.readFailed(error, token);
      return false;
    }
  }
  /** @param {UnreadPage} result @param {string[]} ids */
  apply(result, ids) {
    const unread = new Set(result.unread_message_ids);
    for (const id of ids) {
      this.known.add(id);
      if (unread.has(id)) {
        this.unread.add(id);
        this.arrival.add(id);
      } else this.unread.delete(id);
    }
    this.decorate();
  }

  visibleUnread() {
    /** @type {Set<string>} */
    const ids = new Set();
    if (!document.hidden && this.unread.size) {
      for (const row of messageRows()) {
        const id = messageId(row);
        if (this.unread.has(id) && visible(row)) ids.add(id);
        if (ids.size === 100) break;
      }
    }
    return ids;
  }
  /** @param {Record<string, unknown>} data @param {number} token */
  async postRead(data, token) {
    let cursor = '';
    const result = await this.options.api('/browser/read', {
      method: 'POST',
      data,
      onResponse: (response) => {
        cursor = response.headers.get('X-OpenRelay-Browser-Reads') ?? '';
      },
    });
    if (result?.ok !== true) throw new Error('Couldn’t confirm the read mark.');
    if (token === this.generation && /^\d+$/.test(cursor))
      this.options.onMarked?.(cursor, typeof data.topic_id === 'string');
  }
  // The server covers replies up to the snapshot. Roots and later arrivals still
  // need the ordinary visibility check before they can be marked.
  /** @param {OpenedTopic} opened @param {number} token */
  async markReplies(opened, token) {
    await this.postRead({ topic_id: opened.id, through_seq: opened.through }, token);
    if (token !== this.generation) return;
    for (const reply of opened.replies.values())
      if (reply.seq <= opened.through) this.unread.delete(reply.id);
  }
  /** @param {number} token @param {OpenedTopic | null} opened */
  async markShown(token, opened) {
    if (document.hidden) return false;
    const markTopic = opened && opened === this.topic && opened.current();
    if (markTopic) await this.markReplies(opened, token);
    if (token !== this.generation) return false;
    if (this.topic === opened) this.topic = null;
    // The tab can go into the background while a thread mark is in flight.
    const ids = this.visibleUnread();
    if (ids.size) {
      await this.markIds([...ids], token);
    } else if (markTopic) this.marked();
    return !!markTopic || ids.size > 0;
  }
  /** @param {string[]} ids @param {number} token */
  async markIds(ids, token) {
    await this.postRead({ message_ids: ids }, token);
    if (token !== this.generation) return;
    for (const id of ids) this.unread.delete(id);
    this.marked();
  }
  marked() {
    this.revision++;
    this.countAfterMark = this.options.refreshInbox();
    void this.refresh();
  }
  /** @param {string} id */
  async markSeen(id) {
    if (!this.enabled) return;
    const token = this.generation;
    try {
      await this.markIds([id], token);
    } catch (error) {
      this.readFailed(error, token);
    }
  }
  // Join the Inbox count started by a mark during this refresh.
  async refreshAndCount() {
    const { generation, revision } = this;
    const read = await this.refresh();
    if (generation !== this.generation) return false;
    const count = await (revision === this.revision
      ? this.options.refreshInbox()
      : this.countAfterMark);
    return read !== false && count !== false;
  }
}
