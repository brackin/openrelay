// @ts-check
// Quick full-text message search (Cmd+K / Ctrl+K): debounced live search across authorized
// conversations, keyboard navigation, safe DOM highlight marks, and direct message jump.
/** @import { Chat } from './chat-state.js' */
import { $, el, reconcileChildren } from '../shared/dom.js';
import { messageTime } from '../shared/time.js';
import { openMessageTarget } from './chat-jumps.js';

/**
 * @typedef {{ id: string, seq: number, thread_id: string, topic_root_id: string | null,
 *   sender_id: string, sender_name: string, thread_title: string, thread_kind: 'group' | 'direct',
 *   snippet: string, created_at: string }} SearchHit
 */

const DEBOUNCE_MS = 160;
const EMPTY_PROMPT = 'Type keywords to search channels and direct messages.';

/** Extracts unique lower-cased search tokens for safe client-side `<mark>` highlighting. @param {string} query */
function highlightTokens(query) {
  const words = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
  return [...new Set(words.map((word) => word.toLowerCase()))].filter(Boolean).slice(0, 8);
}

/** Appends `text` into `container`, wrapping token prefix matches in `<mark>` without innerHTML.
 * @param {HTMLElement} container @param {string} text @param {string[]} tokens */
function appendHighlighted(container, text, tokens) {
  if (!tokens.length) {
    container.textContent = text;
    return;
  }
  const escaped = tokens.map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(`(${escaped.join('|')})`, 'giu');
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > cursor) container.append(document.createTextNode(text.slice(cursor, start)));
    container.append(el('mark', '', match[0]));
    cursor = start + match[0].length;
  }
  if (cursor < text.length) container.append(document.createTextNode(text.slice(cursor)));
}

/** Builds one selectable search result row. @param {SearchHit} hit @param {string[]} tokens @param {(hit: SearchHit) => void} choose */
function resultRow(hit, tokens, choose) {
  const item = el('li', 'search-result-item');
  const button = el('button', 'search-result', '', { type: 'button', role: 'option' });
  button.dataset.message = hit.id;
  const meta = el('span', 'search-result-meta');
  const channel = hit.thread_kind === 'direct' ? hit.thread_title : '#' + hit.thread_title;
  meta.append(
    el('strong', 'search-result-sender', hit.sender_name),
    el('span', 'search-result-sep', '·', { 'aria-hidden': 'true' }),
    el('span', 'search-result-thread', channel),
    el('time', 'search-result-time', messageTime(hit.created_at), { dateTime: hit.created_at }),
  );
  const snippet = el('span', 'search-result-snippet');
  appendHighlighted(snippet, hit.snippet, tokens);
  button.append(meta, snippet);
  button.addEventListener('click', () => choose(hit));
  item.append(button);
  return item;
}

/** Updates active keyboard selection styling on the results list. @param {HTMLElement} list @param {number} index */
function highlightActive(list, index) {
  const buttons = [...list.querySelectorAll('button.search-result')];
  buttons.forEach((node, i) => {
    const active = i === index;
    node.classList.toggle('is-active', active);
    node.setAttribute('aria-selected', String(active));
    if (active) node.scrollIntoView({ block: 'nearest' });
  });
}

class SearchDialog {
  /** @type {SearchHit[]} */ hits = [];
  activeIndex = -1;
  requestId = 0;
  /** @type {number | null} */ timer = null;

  /** @param {Chat} chat */
  constructor(chat) {
    this.chat = chat;
    this.dialog = /** @type {HTMLDialogElement} */ ($('dialog#search-dialog'));
    this.input = /** @type {HTMLInputElement} */ ($('input#search-input'));
    this.list = $('#search-results');
    this.status = $('#search-status');
  }
  /** @param {string} message */
  setStatus(message) {
    this.status.textContent = message;
    this.status.hidden = !message;
  }
  /** @param {string} message */
  clearResults(message) {
    this.hits = [];
    this.activeIndex = -1;
    reconcileChildren(this.list, []);
    this.setStatus(message);
  }
  /** @param {SearchHit} hit */
  choose(hit) {
    this.dialog.close();
    void openMessageTarget(this.chat, {
      id: hit.id,
      seq: hit.seq,
      thread_id: hit.thread_id,
      topic_root_id: hit.topic_root_id || undefined,
    }).catch((error) => this.chat.actions.handleError(error));
  }
  /** @param {SearchHit[]} items @param {string} query */
  renderHits(items, query) {
    this.hits = items;
    const tokens = highlightTokens(query);
    reconcileChildren(
      this.list,
      items.map((hit) => resultRow(hit, tokens, (selected) => this.choose(selected))),
    );
    this.activeIndex = items.length ? 0 : -1;
    highlightActive(this.list, this.activeIndex);
    this.setStatus(items.length ? '' : 'No matching messages.');
  }
  /** @param {string} query */
  async run(query) {
    const trimmed = query.trim();
    const current = ++this.requestId;
    if (!trimmed) return this.clearResults(EMPTY_PROMPT);
    this.setStatus('Searching…');
    try {
      const data = await this.chat.api('/search?q=' + encodeURIComponent(trimmed) + '&limit=20');
      if (current !== this.requestId || !this.dialog.open) return;
      this.renderHits(Array.isArray(data?.items) ? data.items : [], trimmed);
    } catch (error) {
      if (current !== this.requestId || !this.dialog.open) return;
      this.clearResults(error instanceof Error ? error.message : 'Search failed.');
    }
  }
  /** @param {number} delta */
  move(delta) {
    if (!this.hits.length) return;
    this.activeIndex = (this.activeIndex + delta + this.hits.length) % this.hits.length;
    highlightActive(this.list, this.activeIndex);
  }
  open() {
    if (!this.chat.state.me || this.dialog.open) return;
    this.dialog.showModal();
    this.input.focus();
    this.input.select();
    // Closing cancelled any request, and older matches may have changed since.
    this.schedule(this.input.value);
  }
  /** @param {string} value */
  schedule(value) {
    this.cancel();
    // Drop the previous matches now, so Enter cannot open one for an older query.
    this.hits = [];
    this.activeIndex = -1;
    if (!value.trim()) {
      this.clearResults(EMPTY_PROMPT);
      return;
    }
    this.timer = window.setTimeout(() => void this.run(value), DEBOUNCE_MS);
  }
  cancel() {
    this.requestId++;
    clearTimeout(this.timer);
    this.timer = null;
  }
  activateSelected() {
    const selected = this.hits[this.activeIndex];
    if (selected) this.choose(selected);
  }
}

/** Wires the Cmd/Ctrl+K shortcut, sidebar Search button, and live search dialog. @param {Chat} chat */
export function wireSearch(chat) {
  const search = new SearchDialog(chat);
  $('#open-search').addEventListener('click', () => search.open());
  $('#search-close').addEventListener('click', () => search.dialog.close());
  search.dialog.addEventListener('click', (event) => {
    if (event.target === search.dialog) search.dialog.close();
  });
  search.dialog.addEventListener('close', () => search.cancel());
  search.input.addEventListener('input', () => search.schedule(search.input.value));
  search.input.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      search.move(1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      search.move(-1);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      search.activateSelected();
    }
  });
  document.addEventListener('keydown', (event) => {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
    if (event.key.toLowerCase() !== 'k' || !chat.state.me) return;
    event.preventDefault();
    if (search.dialog.open) search.dialog.close();
    else search.open();
  });
}
