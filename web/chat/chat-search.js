// @ts-check
// Cmd/Ctrl+K shows available chats immediately and appends full-text message results as they arrive.
/** @import { Chat } from './chat-state.js' */
import { isSearchPage, searchTerms, prefixMatches } from '../../scripts/shared/search-terms.mjs';
import { $, $$, button, el } from '../shared/dom.js';
import { messageTime } from '../shared/time.js';
import { isMac } from '../shared/submit-shortcut.js';
import { validRows } from '../shared/pages.js';
import { openMessageTarget } from './chat-jumps.js';
import { avatar, plural } from './chat-people.js';
import { canOpenMatch, chatMatches, fold } from './chat-matches.js';
import { viewingChat } from './chat-state.js';
import { setNavigationOpen } from './chat-navigation.js';
import { profileIcon } from './conversation-view.js';

/** @import { SearchHit } from '../types.js' */

const DEBOUNCE_MS = 160;
const PAGE_SIZE = 20;
const EARLIER = 'Show earlier results';
const EMPTY_PROMPT = 'Type keywords to search messages.';

/** @param {string} kind @param {string} id @param {() => void} choose */
function option(kind, id, choose) {
  return button(
    '',
    { class: kind, id: kind + '-' + id, role: 'option', 'aria-selected': 'false', tabindex: '-1' },
    choose,
  );
}
/** @param {HTMLButtonElement} control @param {string} [heading] */
function row(control, heading) {
  const item = el('li', { role: 'presentation' });
  if (heading) item.append(el('span', { class: 'search-section', 'aria-hidden': 'true' }, heading));
  item.append(control);
  return item;
}

/** @param {ReturnType<typeof chatMatches>[number]} match */
function chatKind({ current, observer, archived, channel, peer }) {
  if (observer) return 'Read only';
  if (archived) return 'Archived';
  if (current) return 'Current';
  if (channel) return 'Channel';
  return peer ? 'Direct message' : 'Group';
}

/** @param {ReturnType<typeof chatMatches>[number]} match @param {() => void} choose */
function chatOption(match, choose) {
  const { thread, name, channel, peer, people } = match;
  const control = option('search-chat', thread.id, choose);
  const initials = people
    .slice(0, 2)
    .map((person) => person.name.split(/\s+/)[0])
    .join(' ');
  control.append(
    channel
      ? el('span', { class: 'search-hash', 'aria-hidden': 'true' }, '#')
      : profileIcon(peer ?? { name: initials || name, id: thread.id }),
    el('span', { class: 'search-chat-name', title: name }, name),
    el('span', 'search-chat-kind', chatKind(match)),
  );
  return control;
}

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

/** @param {SearchHit} hit @param {ReturnType<typeof prefixMatches>} matches @param {SearchDialog} search */
function messageOption(hit, matches, search) {
  const control = option('search-result', hit.id, () => search.choose(hit));
  control.dataset.message = hit.id;
  const meta = el('span', 'search-result-meta');
  const channel =
    hit.thread_kind === 'direct'
      ? hit.thread_title === hit.sender_name
        ? 'Direct message'
        : hit.thread_title
      : '#' + hit.thread_title;
  const reply = hit.thread_kind === 'group' && hit.topic_root_id && hit.topic_root_id !== hit.id;
  meta.append(
    el('strong', 'search-result-sender', hit.sender_name),
    el('span', { 'aria-hidden': 'true' }, '·'),
    el('span', 'search-result-thread', reply ? channel + ' · in thread' : channel),
    el(
      'time',
      { class: 'search-result-time', dateTime: hit.created_at },
      messageTime(hit.created_at),
    ),
  );
  const snippet = el('span', 'search-result-snippet');
  appendHighlighted(snippet, hit.snippet, matches);
  control.append(avatar(search.chat.state, hit.sender_name, hit.sender_id), meta, snippet);
  return control;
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
  epoch = -1;
  /** @type {AbortController|null} */ request = null;
  /** @type {number | null} */ timer = null;

  /** @param {Chat} chat */
  constructor(chat) {
    this.chat = chat;
    this.dialog = $('dialog#search-dialog');
    this.input = $('input#search-input');
    this.list = $('#search-results');
    this.options = this.list.getElementsByTagName('button');
    this.status = $('#search-status');
    this.more = button(EARLIER, 'load-button button secondary', () => this.earlier());
    this.more.hidden = true;
    this.status.after(this.more);
  }
  /** @param {string} message */
  setStatus(message, { spoken = false } = {}) {
    this.status.textContent = message;
    this.status.classList.toggle('sr-only', spoken);
  }
  /** @param {number} index */
  highlight(index) {
    const previous = this.options[this.activeIndex];
    previous?.classList.remove('is-active');
    previous?.setAttribute('aria-selected', 'false');
    this.activeIndex = index;
    const next = this.options[index];
    this.input.setAttribute('aria-expanded', String(Boolean(next)));
    if (!next) return this.input.removeAttribute('aria-activedescendant');
    this.input.setAttribute('aria-activedescendant', next.id);
    next.classList.add('is-active');
    next.setAttribute('aria-selected', 'true');
    next.scrollIntoView({ block: 'nearest' });
  }
  clearResults() {
    this.cancel();
    this.hits = [];
    this.list.replaceChildren();
    this.more.hidden = true;
    this.highlight(-1);
    this.setStatus('');
  }
  current() {
    return this.dialog.open && this.epoch === this.chat.state.epoch && this.chat.state.me;
  }
  // Use the sidebar's own labels, icons and navigation, without cloning its live counters.
  /** @param {string} query */
  shortcuts(query) {
    if (!query) return [];
    const controls = [];
    const needle = fold(query);
    for (const link of $$('#tasks-link, #inbox-link, #sidebar a[href="/agents.html"]')) {
      const name = $('span', link).textContent;
      if (!name || !fold(name).includes(needle) || link.hidden || link.matches(':disabled'))
        continue;
      const control = option('search-shortcut', name, () => {
        if (!this.current() || !this.list.contains(control)) return;
        this.input.value = '';
        this.dialog.close();
        link.click();
      });
      control.append($('svg', link).cloneNode(true), el('span', '', name));
      controls.push(control);
    }
    return controls;
  }
  /** @param {string} id */
  switchChat(id) {
    if (!this.current()) return;
    const { state } = this.chat;
    if (!canOpenMatch(state, id)) {
      this.clearResults();
      this.setStatus('This chat is no longer available.');
      return;
    }
    this.input.value = '';
    this.dialog.close();
    if (viewingChat(state) && state.selected === id && state.feed.loaded && !state.branch)
      setNavigationOpen(false);
    else void this.chat.actions.selectConversation(id);
    $('#thread-title').focus({ preventScroll: true });
  }
  /** @param {SearchHit} hit */
  choose(hit) {
    if (!this.current() || !this.hits.includes(hit)) return;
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
  /** @param {SearchHit[]} items @param {string} query @param {number} initialIndex */
  renderHits(items, query, initialIndex) {
    // Look ahead one match without skipping it on the next page.
    const offset = this.options.length;
    const earlier = this.hits.length > 0;
    const batch = items.slice(0, PAGE_SIZE);
    if (!earlier && !batch.length) return this.setStatus('No matching messages.');
    this.more.hidden = items.length <= PAGE_SIZE;
    this.more.textContent = EARLIER;
    const matches = prefixMatches(searchTerms(query));
    this.list.append(
      ...batch.map((hit, index) =>
        row(messageOption(hit, matches, this), !earlier && !index ? 'Messages' : undefined),
      ),
    );
    this.hits.push(...batch);
    // A slow first response must never move Enter away from a chat the user chose.
    if (!offset) this.highlight(0);
    if (earlier && this.activeIndex === initialIndex) {
      this.input.focus({ preventScroll: true });
      this.highlight(Math.min(offset, this.options.length - 1));
    }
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
    if (navigator.onLine === false) {
      this.more.textContent = 'Try again';
      return this.setStatus('Reconnect to search messages.');
    }
    if (!this.hits.length) return this.setStatus(error.message || 'Search failed.');
    this.more.textContent = 'Try again';
    this.setStatus('Couldn’t load earlier results. Try again.', { spoken: true });
  }
  /** @param {string} query */
  async run(query) {
    this.timer = null;
    if (!this.current()) return;
    const request = new AbortController();
    this.request = request;
    const current = () => !request.signal.aborted && this.current();
    const before = this.hits.at(-1)?.seq;
    const initialIndex = this.activeIndex;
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
      this.renderHits(data.items, query, initialIndex);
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
    const count = this.options.length;
    if (!count) return;
    if (delta > 0 && this.activeIndex === count - 1 && !this.more.hidden) return this.earlier();
    this.highlight((this.activeIndex + delta + count) % count);
  }
  open() {
    if (!this.chat.state.me || this.dialog.open) return;
    this.epoch = this.chat.state.epoch;
    this.dialog.showModal();
    this.input.focus();
    this.input.select();
    // Closing cancelled any request, and older matches may have changed since.
    this.schedule(this.input.value);
  }
  /** @param {string} value */
  schedule(value) {
    // Retire buttons and the active option before starting the debounce delay.
    this.clearResults();
    if (!this.current()) return;
    const query = value.trim();
    const choices = this.shortcuts(query);
    for (const match of chatMatches(this.chat.state, query)) {
      const control = chatOption(match, () => {
        if (this.list.contains(control)) this.switchChat(match.thread.id);
      });
      choices.push(control);
    }
    const heading = query ? 'Go to' : 'Recent';
    this.list.append(...choices.map((control, index) => row(control, index ? undefined : heading)));
    if (choices.length) this.highlight(0);
    if (!searchTerms(query).length) {
      if (!choices.length) return this.setStatus(query ? 'No matching chats.' : EMPTY_PROMPT);
      return this.setStatus(plural(choices.length, 'chat', 'chats'), { spoken: true });
    }
    this.setStatus('Searching messages…');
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
    this.options[this.activeIndex]?.click();
  }
}

/** Wires the Cmd/Ctrl+K shortcut, sidebar Search button, and live search dialog. @param {Chat} chat */
export function wireSearch(chat) {
  const search = new SearchDialog(chat);
  const prompt = search.input.placeholder;
  const compact = window.matchMedia('(max-width: 425px)');
  const updatePrompt = () => {
    search.input.placeholder = compact.matches ? 'Chats or messages…' : prompt;
  };
  updatePrompt();
  compact.addEventListener('change', updatePrompt);
  const trigger = $('#open-search');
  const shortcut = isMac() ? '⌘K' : 'Ctrl K';
  $('kbd', trigger).textContent = shortcut;
  trigger.title = trigger.getAttribute('aria-label') + ' (' + shortcut + ')';
  trigger.addEventListener('click', () => search.open());
  $('#search-close').addEventListener('click', () => search.dialog.close());
  search.dialog.addEventListener('click', (event) => {
    if (event.target === search.dialog) search.dialog.close();
  });
  search.dialog.addEventListener('close', () => {
    // close is dispatched asynchronously. A quick reopen owns a newer query.
    if (!search.dialog.open) search.clearResults();
  });
  search.input.addEventListener('compositionstart', () => search.clearResults());
  search.input.addEventListener('input', (event) => {
    if (event instanceof InputEvent && event.isComposing) search.clearResults();
    else search.schedule(search.input.value);
  });
  search.input.addEventListener('compositionend', () => search.schedule(search.input.value));
  search.input.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      // The first Escape in a populated search input would only erase the query.
      event.preventDefault();
      search.dialog.close();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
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
