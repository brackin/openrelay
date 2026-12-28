// @ts-check
// @mention composer popup: choosing a person inserts their name and selects them as a recipient.
/** @import { Person } from '../types.js' */
import { getChatMotion } from '../chat/chat-motion.js';
import { profileIcon } from '../chat/conversation-view.js';
import { el, viewportBox } from '../shared/dom.js';
import { composingKey } from '../shared/submit-shortcut.js';

let serial = 0;
/** @param {unknown} value */
const id = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value);
/** @param {Person} person */
const active = (person) => person && person.active !== 0 && person.active !== false;
/** @param {Person} person @param {Person | undefined} other */
function samePerson(person, other) {
  return (
    person.id === other?.id &&
    person.name === other.name &&
    person.avatar === other.avatar &&
    person.kind === other.kind
  );
}

// The person's avatar as Chat shows it everywhere, at the picker's size.
/** @param {Person} person */
function portrait(person) {
  const avatar = profileIcon(person);
  avatar.classList.add('mention-avatar');
  return avatar;
}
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
/** @param {HTMLElement} surface @param {Element} anchor */
function position(surface, anchor) {
  const { left, top, width, height } = viewportBox(),
    rect = anchor.getBoundingClientRect();
  const above = rect.top - 6 - (top + 8),
    below = top + height - 8 - (rect.bottom + 6);
  surface.style.maxWidth = Math.max(120, width - 16) + 'px';
  surface.style.maxHeight = Math.max(80, Math.min(288, Math.max(above, below))) + 'px';
  const box = surface.getBoundingClientRect(),
    y = box.height <= above || above >= below ? rect.top - 6 - box.height : rect.bottom + 6;
  surface.style.left = Math.max(left + 8, Math.min(rect.left, left + width - box.width - 8)) + 'px';
  surface.style.top = Math.max(top + 8, Math.min(y, top + height - box.height - 8)) + 'px';
}

/** @param {HTMLTextAreaElement} input */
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
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', list.id);
  input.setAttribute('aria-expanded', 'false');

  return { picker, list };
}

export class MentionComposer {
  composing = false;
  suppressed = false;
  applying = false;
  selected = 0;
  /** @type {Map<string, Person>} */ roster = new Map();
  /** @type {{ start: number, end: number } | null} The @query being typed. */ range = null;
  /** @type {Person[]} */ options = [];
  /**
   * @param {{ input: HTMLTextAreaElement, getCandidates: () => Person[] | null | undefined,
   *   onSelect?: (person: Person) => void }} options
   */
  constructor({ input, getCandidates, onSelect = () => {} }) {
    const { picker, list } = attachList(input);
    this.input = input;
    this.picker = picker;
    this.list = list;
    this.getCandidates = getCandidates;
    this.onSelect = onSelect;
    this.previous = input.value;
    this.context = this.currentContext();
    this.listen();
    this.sync();
  }

  /** The draft the input shows. */
  currentContext() {
    return this.input.dataset.context || '';
  }
  candidates() {
    const seen = new Set();
    return (this.getCandidates() || []).filter((person) => {
      if (
        !active(person) ||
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
    this.roster.clear();
  }

  sameRoster() {
    const people = this.candidates();
    return (
      people.length === this.roster.size &&
      people.every((person) => samePerson(person, this.roster.get(person.id)))
    );
  }

  sync() {
    const { input } = this,
      context = this.currentContext();
    if (
      context !== this.context ||
      input.value !== this.previous ||
      input.disabled ||
      input.readOnly ||
      (!this.picker.hidden && !this.sameRoster())
    ) {
      this.close();
      this.suppressed = true;
      this.previous = input.value;
      this.context = context;
    }
  }

  /** @param {number} index */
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
    const people = this.candidates();
    const found = people
      .filter((person) => person.name.normalize('NFC').toLocaleLowerCase().includes(search))
      .slice(0, 8);
    if (!found.length) return this.close();
    if (picker.hidden) for (const person of people) this.roster.set(person.id, { ...person });
    // The caret settling after a keystroke runs this again (selectionchange comes later). With
    // the same people listed, the row the arrow keys highlighted meanwhile stays highlighted.
    const same =
      !picker.hidden &&
      found.length === options.length &&
      found.every((person, index) => samePerson(person, options[index]));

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
  /** @param {number} index */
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
    return this.input.readOnly || this.input.disabled || this.currentContext() !== this.context;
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
    input.addEventListener(
      'input',
      (event) => {
        if (this.applying) return;
        this.previous = input.value;
        this.suppressed = event.inputType === 'insertFromPaste';
        this.query();
      },
      true,
    );
    input.addEventListener('keydown', (event) => this.keydown(event), true);
    input.addEventListener('compositionstart', () => {
      this.composing = true;
      this.close();
    });
    input.addEventListener('compositionend', () => {
      this.composing = false;
      this.query();
    });
    input.addEventListener('blur', () => this.close());
    document.addEventListener('selectionchange', () => {
      if (!picker.hidden && document.activeElement === input) this.query();
    });
    document.addEventListener('pointerdown', (event) => {
      if (event.target !== input && !picker.contains(/** @type {Node} */ (event.target)))
        this.close();
    });
    const reposition = () => {
      if (!picker.hidden) position(picker, input);
    };
    window.addEventListener('resize', reposition);
    window.visualViewport?.addEventListener('resize', reposition);
    window.visualViewport?.addEventListener('scroll', reposition);
  }
}
