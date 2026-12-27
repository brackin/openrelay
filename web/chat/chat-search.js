// @ts-check
// Quick full-text message search (Cmd+K / Ctrl+K): debounced live search across authorized
// conversations, keyboard navigation, safe DOM highlight marks, and direct message jump.
/** @import { Chat } from './chat-state.js' */
import { $, button, el } from '../shared/dom.js';
import { messageTime } from '../shared/time.js';
import { openMessageTarget } from './chat-jumps.js';
import { plural } from './chat-people.js';

/**
 * @typedef {{ id: string, seq: number, thread_id: string, topic_root_id: string | null,
 *   sender_id: string, sender_name: string, thread_title: string, thread_kind: 'group' | 'direct',
 *   snippet: string, created_at: string }} SearchHit
 */

const DEBOUNCE_MS = 160;
const EMPTY_PROMPT = 'Type keywords to search channels and direct messages.';

/** Compile the literal search terms once per query, shared by all results. @param {string} query */
function highlightPattern(query) {
  const words = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
  const tokens = [...new Set(words.map((word) => word.toLowerCase()))].slice(0, 8);
  const escaped = tokens.map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return escaped.length ? new RegExp(escaped.join('|'), 'giu') : null;
}

/** @param {HTMLElement} container @param {string} text @param {RegExp | null} pattern */
function appendHighlighted(container, text, pattern) {
  let cursor = 0;
  // matchAll leaves the shared pattern's lastIndex untouched.
  for (const match of pattern ? text.matchAll(pattern) : []) {
    if (match.index > cursor) container.append(text.slice(cursor, match.index));
    container.append(el('mark', '', match[0]));
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) container.append(text.slice(cursor));
}

/** Builds one selectable search result row; its ID is what the input names as the active one. @param {SearchHit} hit @param {RegExp | null} pattern @param {(hit: SearchHit) => void} choose */
function resultRow(hit, pattern, choose) {
  const item = el('li', { role: 'presentation' }, null);
  const control = button(
    '',
    { class: 'search-result', id: 'search-result-' + hit.id, role: 'option' },
    () => choose(hit),
  );
  control.dataset.message = hit.id;
  const meta = el('span', 'search-result-meta');
  const channel = hit.thread_kind === 'direct' ? hit.thread_title : '#' + hit.thread_title;
  meta.append(
    el('strong', 'search-result-sender', hit.sender_name),
    el('span', { 'aria-hidden': 'true' }, '·'),
    el('span', 'search-result-thread', channel),
    el(
      'time',
      { class: 'search-result-time', dateTime: hit.created_at },
      messageTime(hit.created_at),
    ),
  );
  const snippet = el('span', 'search-result-snippet');
  appendHighlighted(snippet, hit.snippet, pattern);
  control.append(meta, snippet);
  item.append(control);
  return item;
}

/** Marks the result the arrow keys chose, for the eye and for a screen reader. @param {HTMLInputElement} input @param {HTMLElement} list @param {number} index */
function highlightActive(input, list, index) {
  const buttons = [...list.querySelectorAll('button.search-result')];
  if (buttons[index]) input.setAttribute('aria-activedescendant', buttons[index].id);
  else input.removeAttribute('aria-activedescendant');
  input.setAttribute('aria-expanded', String(buttons.length > 0));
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
    this.dialog = $('dialog#search-dialog');
    this.input = $('input#search-input');
    this.list = $('#search-results');
    this.status = $('#search-status');
  }
  /** @param {string} message */
  setStatus(message, { spoken = false } = {}) {
    this.status.textContent = message;
    this.status.classList.toggle('sr-only', spoken);
  }
  /** @param {string} message */
  clearResults(message) {
    this.hits = [];
    this.activeIndex = -1;
    this.list.replaceChildren();
    highlightActive(this.input, this.list, -1);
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
    if (!items.length) return this.clearResults('No matching messages.');
    this.hits = items;
    const pattern = highlightPattern(query);
    this.list.replaceChildren(
      ...items.map((hit) => resultRow(hit, pattern, (selected) => this.choose(selected))),
    );
    this.activeIndex = 0;
    highlightActive(this.input, this.list, this.activeIndex);
    this.setStatus(plural(items.length, 'matching message', 'matching messages'), { spoken: true });
  }
  /** @param {string} query */
  async run(query) {
    const request = this.requestId;
    const current = () => request === this.requestId && this.dialog.open;
    this.setStatus('Searching…');
    try {
      const data = await this.chat.api('/search?q=' + encodeURIComponent(query) + '&limit=20');
      if (!current()) return;
      this.renderHits(Array.isArray(data?.items) ? data.items : [], query);
    } catch (error) {
      if (!current()) return;
      this.clearResults(error instanceof Error ? error.message : 'Search failed.');
    }
  }
  /** @param {number} delta */
  move(delta) {
    if (!this.hits.length) return;
    this.activeIndex = (this.activeIndex + delta + this.hits.length) % this.hits.length;
    highlightActive(this.input, this.list, this.activeIndex);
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
    const query = value.trim();
    if (!query) return this.clearResults(EMPTY_PROMPT);
    // Drop the previous matches now, so Enter cannot open one for an older query.
    this.hits = [];
    this.activeIndex = -1;
    this.timer = window.setTimeout(() => void this.run(query), DEBOUNCE_MS);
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
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      search.move(event.key === 'ArrowDown' ? 1 : -1);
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
