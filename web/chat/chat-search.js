// @ts-check
// Quick full-text message search (Cmd+K / Ctrl+K): debounced live search across authorized
// conversations, keyboard navigation, safe DOM highlight marks, and direct message jump.
/** @import { Chat } from './chat-state.js' */
import { isSearchPage, searchTerms, prefixMatches } from '../../scripts/shared/search-terms.mjs';
import { $, button, el } from '../shared/dom.js';
import { messageTime } from '../shared/time.js';
import { isMac } from '../shared/submit-shortcut.js';
import { validRows } from '../shared/pages.js';
import { openMessageTarget } from './chat-jumps.js';
import { plural } from './chat-people.js';

/** @import { SearchHit } from '../types.js' */

const DEBOUNCE_MS = 160;
const PAGE_SIZE = 20;
const EARLIER = 'Show earlier results';
const EMPTY_PROMPT = 'Type keywords to search channels and direct messages.';

/** @param {HTMLElement} container @param {string} text @param {ReturnType<typeof prefixMatches>} matches */
function appendHighlighted(container, text, matches) {
  let cursor = 0;
  for (const { start, end } of matches(text)) {
    if (start > cursor) container.append(text.slice(cursor, start));
    container.append(el('mark', '', text.slice(start, end)));
    cursor = end;
  }
  if (cursor < text.length) container.append(text.slice(cursor));
}

/** Builds one selectable search result row; its ID is what the input names as the active one. @param {SearchHit} hit @param {ReturnType<typeof prefixMatches>} matches @param {(hit: SearchHit) => void} choose */
function resultRow(hit, matches, choose) {
  const item = el('li', { role: 'presentation' }, null);
  const control = button(
    '',
    {
      class: 'search-result',
      id: 'search-result-' + hit.id,
      role: 'option',
      'aria-selected': 'false',
    },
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
  appendHighlighted(snippet, hit.snippet, matches);
  control.append(meta, snippet);
  item.append(control);
  return item;
}

/** Marks the result the arrow keys chose, for the eye and for a screen reader. @param {HTMLInputElement} input @param {HTMLElement} list @param {number} index */
function highlightActive(input, list, index) {
  const previous = list.querySelector('.is-active');
  previous?.classList.remove('is-active');
  previous?.setAttribute('aria-selected', 'false');
  const next = list.children[index]?.firstElementChild;
  input.setAttribute('aria-expanded', String(Boolean(next)));
  if (!next) return input.removeAttribute('aria-activedescendant');
  input.setAttribute('aria-activedescendant', next.id);
  next.classList.add('is-active');
  next.setAttribute('aria-selected', 'true');
  next.scrollIntoView({ block: 'nearest' });
}

/** @param {SearchHit} hit */
function isSearchHit(hit) {
  return (
    typeof hit.thread_id === 'string' &&
    hit.thread_id.length > 0 &&
    (hit.thread_kind === 'direct' || hit.thread_kind === 'group') &&
    (hit.topic_root_id === null ||
      (typeof hit.topic_root_id === 'string' && hit.topic_root_id.length > 0)) &&
    typeof hit.sender_name === 'string' &&
    typeof hit.thread_title === 'string' &&
    typeof hit.snippet === 'string'
  );
}

/** @param {{query:string,items:SearchHit[]}} data @param {string} query @param {number|undefined} before */
function validPage(data, query, before) {
  return (
    isSearchPage(data, query, before) &&
    data.items.length <= PAGE_SIZE + 1 &&
    validRows(data.items) &&
    data.items.every(isSearchHit)
  );
}

class SearchDialog {
  /** @type {SearchHit[]} */ hits = [];
  activeIndex = -1;
  /** @type {AbortController|null} */ request = null;
  /** @type {number | null} */ timer = null;

  /** @param {Chat} chat */
  constructor(chat) {
    this.chat = chat;
    this.dialog = $('dialog#search-dialog');
    this.input = $('input#search-input');
    this.list = $('#search-results');
    this.status = $('#search-status');
    this.more = button(EARLIER, 'load-button button secondary', () => this.earlier());
    this.more.hidden = true;
    this.list.after(this.more);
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
    this.more.hidden = true;
    highlightActive(this.input, this.list, -1);
    this.setStatus(message);
  }
  /** @param {SearchHit} hit */
  choose(hit) {
    if (!this.dialog.open || !this.hits.includes(hit)) return;
    const { epoch } = this.chat.state;
    this.dialog.close();
    void openMessageTarget(this.chat, {
      id: hit.id,
      seq: hit.seq,
      thread_id: hit.thread_id,
      topic_root_id: hit.topic_root_id || undefined,
    }).catch((error) => {
      if (epoch === this.chat.state.epoch) this.chat.actions.handleError(error);
    });
  }
  /** @param {SearchHit[]} items @param {string} query */
  renderHits(items, query) {
    // Look ahead one match without skipping it on the next page.
    const offset = this.hits.length;
    const batch = items.slice(0, PAGE_SIZE);
    if (!offset && !batch.length) return this.clearResults('No matching messages.');
    this.more.hidden = items.length <= PAGE_SIZE;
    this.more.textContent = EARLIER;
    const matches = prefixMatches(searchTerms(query));
    this.list.append(
      ...batch.map((hit) => resultRow(hit, matches, (selected) => this.choose(selected))),
    );
    this.hits.push(...batch);
    this.activeIndex = Math.min(offset, this.hits.length - 1);
    if (offset) this.input.focus({ preventScroll: true });
    highlightActive(this.input, this.list, this.activeIndex);
    const total = plural(this.hits.length, 'matching message', 'matching messages');
    this.setStatus(this.more.hidden ? total : total + ' shown. More available.', { spoken: true });
  }
  earlier() {
    if (this.more.hidden || this.request) return;
    void this.run(this.input.value.trim());
  }
  /** @param {import('../shared/api-client.js').ApiError} error */
  failed(error) {
    if (error.status === 401) return this.chat.actions.handleError(error);
    if (!this.hits.length) return this.clearResults(error.message || 'Search failed.');
    this.more.textContent = 'Try again';
    this.setStatus('Couldn’t load earlier results. Try again.', { spoken: true });
  }
  /** @param {string} query */
  async run(query) {
    this.timer = null;
    const request = new AbortController();
    this.request = request;
    const { epoch } = this.chat.state;
    const current = () =>
      !request.signal.aborted && this.dialog.open && this.chat.state.epoch === epoch;
    const before = this.hits.at(-1)?.seq;
    const params = new URLSearchParams({ q: query, limit: String(PAGE_SIZE + 1) });
    if (before) {
      params.set('before', String(before));
      this.more.disabled = true;
      this.more.textContent = 'Loading…';
    }
    try {
      const data = await this.chat.api('/search?' + params, { signal: request.signal });
      if (!current()) return;
      if (!validPage(data, query, before))
        throw new Error('Couldn’t load the search results. Please try again.');
      this.renderHits(data.items, query);
    } catch (error) {
      if (current()) this.failed(error);
    } finally {
      if (this.request === request) {
        this.request = null;
        this.more.disabled = false;
      }
    }
  }
  /** @param {number} delta */
  move(delta) {
    if (!this.hits.length) return;
    if (delta > 0 && this.activeIndex === this.hits.length - 1 && !this.more.hidden)
      return this.earlier();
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
    // Retire buttons and the active option before starting the debounce delay.
    this.clearResults(query ? 'Searching…' : EMPTY_PROMPT);
    if (query && this.dialog.open)
      this.timer = window.setTimeout(() => void this.run(query), DEBOUNCE_MS);
  }
  cancel() {
    this.more.disabled = false;
    this.request?.abort();
    this.request = null;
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
  const trigger = $('#open-search');
  const shortcut = isMac() ? '⌘K' : 'Ctrl K';
  $('kbd', trigger).textContent = shortcut;
  trigger.title = 'Search messages (' + shortcut + ')';
  trigger.addEventListener('click', () => search.open());
  $('#search-close').addEventListener('click', () => search.dialog.close());
  search.dialog.addEventListener('click', (event) => {
    if (event.target === search.dialog) search.dialog.close();
  });
  search.dialog.addEventListener('close', () => {
    // close is dispatched asynchronously. A quick reopen owns a newer query.
    if (!search.dialog.open) {
      search.cancel();
      search.clearResults(EMPTY_PROMPT);
    }
  });
  search.input.addEventListener('compositionstart', () => search.schedule(''));
  search.input.addEventListener('input', (event) => {
    search.schedule(event instanceof InputEvent && event.isComposing ? '' : search.input.value);
  });
  search.input.addEventListener('compositionend', () => search.schedule(search.input.value));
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
    if (event.isComposing || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey)
      return;
    if (event.key.toLowerCase() !== 'k' || !chat.state.me) return;
    event.preventDefault();
    if (search.dialog.open) search.dialog.close();
    else search.open();
  });
}
