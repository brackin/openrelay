// @ts-check
// @mention composer popup: choosing a person inserts their name and selects them as a recipient.
/** @import { Person } from './types.js' */
import { getChatMotion } from './chat-motion.js';
import { profileIcon } from './conversation-view.js';
import { el, viewportBox } from './dom.js';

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

/**
 * @param {{ input: HTMLTextAreaElement, getCandidates: () => Person[] | null | undefined, getSelfId?: () => string | null,
 *   getContext?: () => string, onSelect?: (person: Person) => void }} options
 */
export function attachMentionComposer({
  input,
  getCandidates,
  getSelfId = () => null,
  getContext = () => input.dataset.context || '',
  onSelect = () => {},
}) {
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
  let previous = input.value,
    context = getContext(),
    composing = false,
    suppressed = false,
    applying = false,
    selected = 0,
    signature = '';
  /** @type {{ start: number, end: number } | null} The @query being typed. */ let range = null;
  /** @type {Person[]} */ let options = [];
  // Destroying the composer removes every listener it added.
  const listening = new AbortController(),
    signal = listening.signal;
  function candidates() {
    const seen = new Set();
    return (getCandidates() || []).filter((person) => {
      if (
        !active(person) ||
        person.id === getSelfId() ||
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
  function close() {
    getChatMotion(picker.ownerDocument).stop(picker);
    picker.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    range = null;
    options = [];
  }
  function sync({ context: nextContext = getContext() } = {}) {
    // Sorted: two loads may list the same people in another order, which is not a change of
    // roster that should close open suggestions.
    const nextSignature = candidates()
      .map((person) => [person.id, person.name, person.kind, person.avatar].join(':'))
      .sort()
      .join('|');
    if (
      nextContext !== context ||
      input.value !== previous ||
      nextSignature !== signature ||
      input.disabled ||
      input.readOnly
    ) {
      close();
      suppressed = true;
      previous = input.value;
      context = nextContext;
      signature = nextSignature;
    }
  }
  function highlight(index) {
    selected = (index + options.length) % options.length;
    [...list.children].forEach((row, at) =>
      row.setAttribute('aria-selected', String(at === selected)),
    );
    input.setAttribute('aria-activedescendant', list.children[selected].id);
    const row = list.children[selected].getBoundingClientRect(),
      bounds = picker.getBoundingClientRect();
    if (row.bottom > bounds.bottom) picker.scrollTop += row.bottom - bounds.bottom;
    else if (row.top < bounds.top) picker.scrollTop -= bounds.top - row.top;
  }
  function unavailable() {
    return (
      suppressed ||
      composing ||
      input.disabled ||
      input.readOnly ||
      document.activeElement !== input ||
      input.selectionStart !== input.selectionEnd
    );
  }
  function query() {
    if (unavailable()) return close();
    const caret = input.selectionStart;
    const match = /(?:^|[\s([{])@([^\n@]{0,80})$/u.exec(input.value.slice(0, caret));
    if (!match) return close();
    const search = match[1].normalize('NFC').toLocaleLowerCase();
    const found = candidates()
      .filter((person) => person.name.normalize('NFC').toLocaleLowerCase().includes(search))
      .slice(0, 8);
    if (!found.length) return close();
    // The caret settling after a keystroke runs this again (selectionchange comes later). With
    // the same people listed, the row the arrow keys highlighted meanwhile stays highlighted.
    const same =
      !picker.hidden &&
      found.length === options.length &&
      found.every((person, index) => person.id === options[index].id);
    options = found;
    range = { start: caret - match[1].length - 1, end: caret };
    if (!same) selected = 0;
    list.replaceChildren(
      ...options.map((person, index) => {
        const row = el('div', 'mention-option');
        row.id = list.id + '-' + index;
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', String(index === selected));
        row.append(portrait(person), el('span', 'mention-option-name', person.name));
        row.addEventListener('pointerdown', (event) => {
          event.preventDefault();
        });
        row.addEventListener('click', () => choose(index));
        return row;
      }),
    );
    const opening = picker.hidden;
    picker.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    input.setAttribute('aria-activedescendant', list.children[selected].id);
    position(picker, input);
    if (opening) getChatMotion(picker.ownerDocument).surface(picker);
  }
  function choose(index) {
    const person = options[index],
      selection = range;
    if (
      !person ||
      !selection ||
      composing ||
      input.readOnly ||
      input.disabled ||
      getContext() !== context ||
      !candidates().some((item) => item.id === person.id && item.name === person.name)
    )
      return close();
    const label = '@' + person.name,
      suffix = /^\s/.test(input.value.slice(selection.end)) ? '' : ' ';
    input.setRangeText(label + suffix, selection.start, selection.end, 'end');
    previous = input.value;
    suppressed = true;
    close();
    onSelect(person);
    applying = true;
    input.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        inputType: 'insertReplacementText',
        data: label + suffix,
      }),
    );
    applying = false;
    input.focus({ preventScroll: true });
  }
  input.addEventListener(
    'input',
    (event) => {
      if (applying) return;
      previous = input.value;
      suppressed = event.inputType === 'insertFromPaste';
      query();
    },
    { capture: true, signal },
  );
  // What each picker key does once its default is prevented.
  const keyActions = {
    close: () => {
      suppressed = true;
      close();
    },
    /** @param {KeyboardEvent} event */
    move: (event) => highlight(selected + (event.key === 'ArrowDown' ? 1 : -1)),
    /** @param {KeyboardEvent} event */
    choose: (event) => {
      if (!event.repeat) choose(selected);
    },
  };
  input.addEventListener(
    'keydown',
    (event) => {
      if (composingKey(event) || composing || picker.hidden) return;
      if (input.readOnly || input.disabled || getContext() !== context) return close();
      const action = pickerAction(event);
      if (!action) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      keyActions[action](event);
    },
    { capture: true, signal },
  );
  input.addEventListener(
    'compositionstart',
    () => {
      composing = true;
      close();
    },
    { signal },
  );
  input.addEventListener(
    'compositionend',
    () => {
      composing = false;
      query();
    },
    { signal },
  );
  input.addEventListener('blur', () => close(), { signal });
  document.addEventListener(
    'selectionchange',
    () => {
      if (!picker.hidden && document.activeElement === input) query();
    },
    { signal },
  );
  document.addEventListener(
    'pointerdown',
    (event) => {
      if (event.target !== input && !picker.contains(/** @type {Node} */ (event.target))) close();
    },
    { signal },
  );
  const reposition = () => {
    if (!picker.hidden) position(picker, input);
  };
  window.addEventListener('resize', reposition, { signal });
  window.visualViewport?.addEventListener('resize', reposition, { signal });
  window.visualViewport?.addEventListener('scroll', reposition, { signal });
  sync();
  return {
    sync,
    close,
    destroy() {
      close();
      listening.abort();
      picker.remove();
      for (const [name, value] of previousAttributes) {
        if (value === null) input.removeAttribute(name);
        else input.setAttribute(name, value);
      }
    },
  };
}
