// @ts-check
// Browser-only human unread/seen state: opening a conversation marks its shown messages seen
// in browser_message_reads. Never writes agent receipts.
import { rotatingIds } from '../messages/message-metadata.js';
import { keepMessagePosition } from '../chat/chat-scroll.js';
import { $$, el } from '../shared/dom.js';
import { unauthorized } from '../shared/api-client.js';

const READ_LIMIT = 100;

/**
 * @typedef {{ message_ids: string[] } | { topic_id: string, through_seq: number }} ReadMark
 * @typedef {import('../types.js').UnreadConversation} UnreadConversation
 * @typedef {{ conversations:UnreadConversation[], unread_message_ids:string[] }} UnreadPage
 * @typedef {import('../chat/chat-state.js').Branch} Branch
 * @typedef {{ id: string, through: number, current: () => boolean, replies: Branch['items'] }} OpenedTopic
 */

/**
 * The first new message shows a dot, sender and time even in a run by the same person.
 * Keep an accessible label on each arrival.
 * @param {HTMLElement} element @param {boolean} isNew @param {boolean} boundary
 */
function markRow(element, isNew, boundary) {
  const host = element.closest('.topic-entry');
  element.classList.toggle('is-new', isNew);
  host?.classList.toggle('is-new', isNew);
  element.classList.toggle('is-unread-boundary', boundary);
  host?.classList.toggle('is-unread-boundary', boundary);
  let label = element.querySelector('.new-message-label');
  if (isNew && !label) {
    label = el('span', 'sr-only new-message-label', 'New message. ');
    element.querySelector('.message-meta')?.prepend(label);
  }
  if (!isNew) label?.remove();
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

  /** @param {{ api: import('../shared/api-client.js').Api, onChange: () => void, refreshInbox: () => Promise<boolean>, onMarked?: (cursor: string, mark: ReadMark) => void }} options */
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

  /** @param {Element} list */
  decorateList(list) {
    let first = true;
    for (const element of messageRows(list)) {
      const isNew = this.enabled && this.arrival.has(messageId(element));
      markRow(element, isNew, isNew && first);
      if (isNew) first = false;
    }
  }
  decorate() {
    keepMessagePosition(() => {
      for (const list of document.querySelectorAll('#messages,#topic-root,#topic-messages'))
        this.decorateList(list);
    });
  }

  /** @param {HTMLElement} row */
  needsRead(row) {
    const id = messageId(row);
    return (!this.known.has(id) || this.unread.has(id)) && visible(row);
  }

  rendered() {
    this.decorate();
    if (!this.enabled || document.hidden) return;
    if (this.topic || messageRows().some((row) => this.needsRead(row))) void this.refresh();
  }
  // Keep the arrival dot for the life of the conversation even after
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

  // Rows above the scroll viewport still have layout boxes. Giving all of them
  // priority would permanently exclude new arrivals after the first 100 rows.
  snapshot() {
    const rows = messageRows();
    const all = [...new Set(rows.map(messageId))];
    const priority = rows.filter((row) => this.needsRead(row)).map(messageId);
    const ids = rotatingIds(all, priority, { rotation: this.rotation, limit: READ_LIMIT });
    this.rotation += 40;
    return { ids, more: priority.length > READ_LIMIT };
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
    const { ids, more } = this.snapshot();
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
        if (more && !document.hidden) this.queued = true;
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
        if (ids.size === READ_LIMIT) break;
      }
    }
    return ids;
  }
  /** @param {ReadMark} data @param {number} token */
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
    if (token === this.generation && /^\d+$/.test(cursor)) this.options.onMarked?.(cursor, data);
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
