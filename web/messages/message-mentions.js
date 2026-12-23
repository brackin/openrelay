// @ts-check
// @mention composer popup: choosing a person inserts their name and selects them as a recipient.
/** @import { Person } from '../types.js' */
import { getChatMotion } from '../chat/chat-motion.js';
import { profileIcon } from '../chat/conversation-view.js';
import { el, viewportBox } from '../shared/dom.js';

let serial = 0;
const id = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value);
const active = (person) => person && person.active !== 0 && person.active !== false;

// The person's avatar as Chat shows it everywhere, at the picker's size.
function portrait(person) {
  const avatar = profileIcon(person);
  avatar.classList.add('mention-avatar');
  return avatar;
}
// A key that belongs to text composition (IME) rather than to the picker.
/** @param {KeyboardEvent} event */
const composingKey = (event) => event.isComposing || event.keyCode === 229;
/**
 * What a key does while suggestions are open: Escape closes them, the arrows move the choice,
 * and Enter or Tab without modifiers chooses.
 * @param {KeyboardEvent} event @returns {'close' | 'move' | 'choose' | null}
 */
function pickerAction(event) {
  if (event.key === 'Escape') return 'close';
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') return 'move';
  if (
    (event.key === 'Enter' || event.key === 'Tab') &&
    !event.shiftKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey
  )
    return 'choose';
  return null;
}
function position(surface, anchor) {
  const { left, top, width, height } = viewportBox(),
    rect = anchor.getBoundingClientRect();
  surface.style.maxWidth = Math.max(120, width - 16) + 'px';
  surface.style.maxHeight = Math.max(80, Math.min(288, height - 16)) + 'px';
  const box = surface.getBoundingClientRect(),
    above = rect.top - box.height - 6,
    below = rect.bottom + 6;
  const y = above >= top + 8 || below + box.height > top + height - 8 ? above : below;
  surface.style.left = Math.max(left + 8, Math.min(rect.left, left + width - box.width - 8)) + 'px';
  surface.style.top = Math.max(top + 8, Math.min(y, top + height - box.height - 8)) + 'px';
}

function attachList(input) {
  const picker = el('div', 'mention-picker'),
    list = el('div', 'mention-options'),
    caption = el('div', 'mention-picker-caption', 'Notify someone');
  picker.id = 'mention-picker-' + ++serial;
  picker.hidden = true;
  list.id = picker.id + '-list';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'People in this conversation');
  picker.append(caption, list);
  document.body.append(picker);
  const previousAttributes = new Map(
    ['aria-autocomplete', 'aria-controls', 'aria-expanded', 'aria-activedescendant'].map((name) => [
      name,
      input.getAttribute(name),
    ]),
  );
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', list.id);
  input.setAttribute('aria-expanded', 'false');

  return { picker, list, previousAttributes };
}

export class MentionComposer {
  composing = false;
  suppressed = false;
  applying = false;
  selected = 0;
  signature = '';
  listening = new AbortController();
  /** @type {{ start: number, end: number } | null} The @query being typed. */ range = null;
  /** @type {Person[]} */ options = [];
  /**
   * @param {{ input: HTMLTextAreaElement, getCandidates: () => Person[] | null | undefined, getSelfId?: () => string | null,
   *   getContext?: () => string, onSelect?: (person: Person) => void }} options
   */
  constructor({
    input,
    getCandidates,
    getSelfId = () => null,
    getContext = () => input.dataset.context || '',
    onSelect = () => {},
  }) {
    const { picker, list, previousAttributes } = attachList(input);
    this.input = input;
    this.picker = picker;
    this.list = list;
    this.previousAttributes = previousAttributes;
    this.getCandidates = getCandidates;
    this.getSelfId = getSelfId;
    this.getContext = getContext;
    this.onSelect = onSelect;
    this.previous = input.value;
    this.context = getContext();
    this.listen();
    this.sync();
  }

  candidates() {
    const self = this.getSelfId();
    const seen = new Set();
    return (this.getCandidates() || []).filter((person) => {
      if (
        !active(person) ||
        person.id === self ||
        !id(person.id) ||
        typeof person.name !== 'string' ||
        !person.name.trim() ||
        /[\r\n\x00-\x1f]/.test(person.name) ||
        seen.has(person.id)
      )
        return false;
      seen.add(person.id);
      return true;
    });
  }

  close() {
    if (this.picker.hidden) return;
    getChatMotion(this.picker.ownerDocument).stop(this.picker);
    this.picker.hidden = true;
    this.input.setAttribute('aria-expanded', 'false');
    this.input.removeAttribute('aria-activedescendant');
    this.range = null;
    this.options = [];
  }

  sync({ context = this.getContext() } = {}) {
    const { input } = this;
    const signature = JSON.stringify(
      this.candidates()
        .sort((a, b) => a.id.localeCompare(b.id))
        .map(({ id, name, kind, avatar }) => [id, name, kind, avatar]),
    );
    if (
      context !== this.context ||
      input.value !== this.previous ||
      signature !== this.signature ||
      input.disabled ||
      input.readOnly
    ) {
      this.close();
      this.suppressed = true;
      this.previous = input.value;
      this.context = context;
      this.signature = signature;
    }
  }

  highlight(index) {
    const { picker, list, input, options } = this;
    const selected = (index + options.length) % options.length;
    this.selected = selected;
    [...list.children].forEach((row, at) =>
      row.setAttribute('aria-selected', String(at === selected)),
    );
    input.setAttribute('aria-activedescendant', list.children[selected].id);
    const row = list.children[selected].getBoundingClientRect(),
      bounds = picker.getBoundingClientRect();
    if (row.bottom > bounds.bottom) picker.scrollTop += row.bottom - bounds.bottom;
    else if (row.top < bounds.top) picker.scrollTop -= bounds.top - row.top;
  }

  unavailable() {
    const { input, suppressed, composing } = this;
    return (
      suppressed ||
      composing ||
      input.disabled ||
      input.readOnly ||
      document.activeElement !== input ||
      input.selectionStart !== input.selectionEnd
    );
  }

  query() {
    if (this.unavailable()) return this.close();
    const { input, options, picker } = this;
    const caret = input.selectionStart;
    const match = /(?:^|[\s([{])@([^\n@]{0,80})$/u.exec(input.value.slice(0, caret));
    if (!match) return this.close();
    const search = match[1].normalize('NFC').toLocaleLowerCase();
    const found = this.candidates()
      .filter((person) => person.name.normalize('NFC').toLocaleLowerCase().includes(search))
      .slice(0, 8);
    if (!found.length) return this.close();
    // The caret settling after a keystroke runs this again (selectionchange comes later). With
    // the same people listed, the row the arrow keys highlighted meanwhile stays highlighted.
    const same =
      !picker.hidden &&
      found.length === options.length &&
      found.every(
        (person, index) =>
          person.id === options[index].id &&
          person.name === options[index].name &&
          person.avatar === options[index].avatar &&
          person.kind === options[index].kind,
      );

    this.range = { start: caret - match[1].length - 1, end: caret };
    this.options = found;
    if (!same) this.render();
    position(picker, input);
  }

  render() {
    const { picker, list, options, input } = this;
    this.selected = 0;
    list.replaceChildren(
      ...options.map((person, index) => {
        const row = el('div', 'mention-option');
        row.id = list.id + '-' + index;
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', String(index === 0));
        row.append(portrait(person), el('span', 'mention-option-name', person.name));
        row.addEventListener('pointerdown', (event) => event.preventDefault());
        row.addEventListener('click', () => this.choose(index));
        return row;
      }),
    );
    const opening = picker.hidden;
    picker.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    input.setAttribute('aria-activedescendant', list.children[0].id);

    if (opening) getChatMotion(picker.ownerDocument).surface(picker);
  }
  choose(index) {
    const { input, options, range, composing, onSelect } = this;
    const person = options[index],
      selection = range;
    if (
      !person ||
      !selection ||
      composing ||
      this.stale() ||
      !this.candidates().some((item) => item.id === person.id && item.name === person.name)
    )
      return this.close();
    const label = '@' + person.name,
      suffix = /^\s/.test(input.value.slice(selection.end)) ? '' : ' ';
    input.setRangeText(label + suffix, selection.start, selection.end, 'end');
    this.previous = input.value;
    this.suppressed = true;
    this.close();
    onSelect(person);
    this.applying = true;
    input.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        inputType: 'insertReplacementText',
        data: label + suffix,
      }),
    );
    this.applying = false;
    input.focus({ preventScroll: true });
  }

  stale() {
    return this.input.readOnly || this.input.disabled || this.getContext() !== this.context;
  }
  /** @param {KeyboardEvent} event */
  keydown(event) {
    const { picker, selected } = this;
    if (composingKey(event) || this.composing || picker.hidden) return;
    if (this.stale()) return this.close();
    const action = pickerAction(event);
    if (!action) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (action === 'close') {
      this.suppressed = true;
      this.close();
    } else if (action === 'move') this.highlight(selected + (event.key === 'ArrowDown' ? 1 : -1));
    else if (!event.repeat) this.choose(selected);
  }

  listen() {
    const { input, picker } = this;
    const { signal } = this.listening;
    const capture = { capture: true, signal };
    input.addEventListener(
      'input',
      (event) => {
        if (this.applying) return;
        this.previous = input.value;
        this.suppressed = event.inputType === 'insertFromPaste';
        this.query();
      },
      capture,
    );
    input.addEventListener('keydown', (event) => this.keydown(event), capture);
    input.addEventListener(
      'compositionstart',
      () => {
        this.composing = true;
        this.close();
      },
      { signal },
    );
    input.addEventListener(
      'compositionend',
      () => {
        this.composing = false;
        this.query();
      },
      { signal },
    );
    input.addEventListener('blur', () => this.close(), { signal });
    document.addEventListener(
      'selectionchange',
      () => {
        if (!picker.hidden && document.activeElement === input) this.query();
      },
      { signal },
    );
    document.addEventListener(
      'pointerdown',
      (event) => {
        if (event.target !== input && !picker.contains(/** @type {Node} */ (event.target)))
          this.close();
      },
      { signal },
    );
    const reposition = () => {
      if (!picker.hidden) position(picker, input);
    };
    window.addEventListener('resize', reposition, { signal });
    window.visualViewport?.addEventListener('resize', reposition, { signal });
    window.visualViewport?.addEventListener('scroll', reposition, { signal });
  }
  destroy() {
    this.close();
    this.listening.abort();
    this.picker.remove();
    for (const [name, value] of this.previousAttributes) {
      if (value === null) this.input.removeAttribute(name);
      else this.input.setAttribute(name, value);
    }
  }
}
