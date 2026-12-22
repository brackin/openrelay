// @ts-check
// The reaction picker and the people card share a single active button.
import { el, button as domButton, icon, reconcileChildren } from './dom.js';
import { fitPopover, watchMessageAnchor } from './message-popover.js';
import { EMOJI_GROUPS } from './emoji-data.js';

export const QUICK = ['👍', '‼️', '🤣'];
const POPULAR = [...QUICK, '❤️', '🔥', '🎉', '👀', '😂', '🙏', '🤔', '✅', '🙌'];
const ALL = EMOJI_GROUPS.flatMap((group) => group.emoji);
const names = new Map(ALL.map((item) => [item.emoji, item.name]));
export const nameOf = (emoji) => names.get(emoji) || emoji;
// The picker shows this many emoji at first and adds this many for each Show more.
const PAGE = 240;
/**
 * A labelled control: the label is its accessible name and tooltip.
 * @param {string} label @param {string} className @param {(event: MouseEvent) => void} run
 */
export function button(label, className, run) {
  return domButton('', className, run, { 'aria-label': label, title: label });
}
// Where a picker's message is on screen. A scroll closes the picker only once it moves this.
/** @param {Element} anchor */
const spotOf = (anchor) => (anchor.closest('.message') || anchor).getBoundingClientRect();
// Build once on the first search. Opening the picker or using a quick reaction needs no index.
/** @type {string[] | undefined} */
let searchTerms;
// The emoji matching a search, or else those in the chosen category.
export function emojiChoices(query, categoryId) {
  if (query) {
    const terms = (searchTerms ??= ALL.map(({ name, emoji }) =>
      (name + ' ' + emoji).toLocaleLowerCase(),
    ));
    return ALL.filter((_, index) => terms[index].includes(query));
  }
  if (categoryId === 'popular') return POPULAR.map((emoji) => ({ emoji, name: nameOf(emoji) }));
  return EMOJI_GROUPS.find((group) => group.id === categoryId)?.emoji || [];
}
// How many emoji a search found, and how many of them show.
function searchSummary(total, shown) {
  if (!total) return 'No matching emoji.';
  return `${total} ${total === 1 ? 'result' : 'results'}${total > shown ? ' · showing ' + shown : ''}`;
}

function buildPicker(closePicker, render) {
  const picker = el('section', 'emoji-picker', '', {
    id: 'emoji-picker',
    role: 'dialog',
    'aria-label': 'Add a reaction',
    hidden: '',
  });
  const header = el('div', 'emoji-picker-header');
  const search = el('input', 'emoji-search', undefined, {
    type: 'search',
    placeholder: 'Search emoji',
    'aria-label': 'Search emoji',
  });
  const close = button('Close emoji picker', 'emoji-picker-close', closePicker);
  close.textContent = '×';
  header.append(search, close);
  const category = el('select', 'emoji-category', undefined, { 'aria-label': 'Emoji category' });
  category.append(
    new Option('Quick reactions', 'popular'),
    ...EMOJI_GROUPS.map((group) => new Option(group.name, group.id)),
  );
  const resultStatus = el('p', 'emoji-results-status'),
    results = el('div', 'emoji-grid');
  results.setAttribute('aria-label', 'Emoji');
  resultStatus.setAttribute('role', 'status');

  const more = button('Show more emoji', 'emoji-more', () => render(true));
  more.textContent = 'Show more';
  more.hidden = true;
  picker.append(header, category, resultStatus, results, more);
  document.body.append(picker);

  search.addEventListener('input', () => render());
  category.addEventListener('change', () => {
    search.value = '';
    render();
  });
  return { picker, search, category, results, resultStatus, more };
}

function buildTooltip() {
  const tooltip = el('div', 'metadata-popover reaction-tooltip', '', {
    id: 'reaction-tooltip',
    role: 'tooltip',
    hidden: '',
  });
  document.body.append(tooltip);
  const tooltipHeader = el('div', 'reaction-card-header'),
    tooltipEmoji = el('span', 'reaction-card-emoji'),
    tooltipPeople = el('ul', 'reaction-people');
  tooltipEmoji.setAttribute('role', 'img');
  tooltipPeople.tabIndex = 0;
  tooltipPeople.setAttribute('aria-label', 'People who reacted');
  tooltipHeader.append(tooltipEmoji);
  tooltip.append(tooltipHeader, tooltipPeople);

  return { tooltip, tooltipEmoji, tooltipPeople };
}

// The tooltip sits centred above its pill, or below when there is more room there.
function placeTooltip(tooltip, view) {
  const { rect, leftEdge, topEdge, right, bottom } = view;
  let box = tooltip.getBoundingClientRect();
  const spaceAbove = rect.top - topEdge - 10,
    spaceBelow = bottom - rect.bottom - 10;
  const above = spaceAbove >= box.height || (spaceAbove >= spaceBelow && spaceBelow < box.height);
  tooltip.style.maxHeight = Math.max(0, Math.min(280, above ? spaceAbove : spaceBelow)) + 'px';
  box = tooltip.getBoundingClientRect();
  const left = Math.max(
    leftEdge,
    Math.min(rect.left + rect.width / 2 - box.width / 2, right - box.width),
  );
  tooltip.style.left = left + 'px';
  tooltip.style.top = (above ? rect.top - box.height - 10 : rect.bottom + 10) + 'px';
  tooltip.dataset.placement = above ? 'above' : 'below';
  tooltip.style.setProperty(
    '--reaction-arrow-left',
    Math.max(18, Math.min(box.width - 18, rect.left + rect.width / 2 - left)) + 'px',
  );
}

function placePicker(picker, view) {
  const { rect, leftEdge, topEdge, right, bottom } = view,
    box = picker.getBoundingClientRect();
  picker.style.left = Math.max(leftEdge, Math.min(rect.left, right - box.width)) + 'px';
  const above = rect.top - box.height - 8;
  picker.style.top =
    (above >= topEdge ? above : Math.max(topEdge, Math.min(rect.bottom + 8, bottom - box.height))) +
    'px';
}

export class ReactionPopovers {
  /** @type {HTMLButtonElement | null} */ anchor = null;
  /** @type {DOMRect | null} */ pickerSpot = null;
  /** @type {number | null} */ tooltipTimer = null;
  resultLimit = PAGE;
  choices = buildPicker(
    () => this.hide(true),
    (more) => this.renderPicker(more),
  );
  people = buildTooltip();

  /** @param {{avatar:(name:string,id:string)=>HTMLElement, lookup:(id:string,emoji:string)=>any, toggle:(id:string,emoji:string)=>void}} actions */
  constructor(actions) {
    this.actions = actions;
    const { tooltip } = this.people;
    tooltip.addEventListener('pointerenter', () => clearTimeout(this.tooltipTimer));
    tooltip.addEventListener('pointerleave', this.leaveTooltip);
    tooltip.addEventListener('focusin', () => clearTimeout(this.tooltipTimer));
    tooltip.addEventListener('focusout', this.leaveTooltip);
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !this.anchor) return;
      event.preventDefault();
      if (tooltip.contains(document.activeElement)) this.anchor.focus({ preventScroll: true });
      this.hide(this.picking);
    });
    /** @param {Event} event */
    const outside = (event) => {
      const target = /** @type {Node} */ (event.target);
      if (this.anchor && !this.anchor.contains(target) && !this.popup.contains(target)) this.hide();
    };
    document.addEventListener('pointerdown', outside, { capture: true });
    document.addEventListener('focusin', outside);
    document.addEventListener(
      'scroll',
      (event) => {
        if (!this.anchor || this.popup.contains(/** @type {Node} */ (event.target))) return;
        // Ignore a scroll delivered a frame after the picker opened if its message hasn't moved.
        if (this.pickerSpot) {
          const spot = spotOf(this.anchor);
          if (
            Math.abs(spot.top - this.pickerSpot.top) <= 1 &&
            Math.abs(spot.left - this.pickerSpot.left) <= 1
          )
            return;
        }
        this.hide();
      },
      { capture: true, passive: true },
    );
    watchMessageAnchor(this, () => this.position());
  }

  get picking() {
    return Boolean(this.anchor?.dataset.reactionAdd);
  }
  get popup() {
    return this.picking ? this.choices.picker : this.people.tooltip;
  }
  position() {
    if (!this.anchor) return;
    const popup = this.popup;
    const view = fitPopover(
      popup,
      this.anchor,
      this.picking ? { width: 350, height: 440 } : { width: 260, height: 280 },
    );
    if (!view) return this.hide();
    if (this.picking) {
      this.pickerSpot = spotOf(this.anchor);
      placePicker(popup, view);
    } else placeTooltip(popup, view);
  }
  hide(focus = false) {
    clearTimeout(this.tooltipTimer);
    const previous = this.anchor;
    if (!previous) return;
    const popup = this.popup;
    if (this.picking) {
      previous.setAttribute('aria-expanded', 'false');
      previous.closest('.message-reactions')?.classList.remove('picker-open');
      this.pickerSpot = null;
    } else {
      previous.removeAttribute('aria-describedby');
      this.people.tooltipPeople.scrollTop = 0;
    }
    popup.hidden = true;
    this.anchor = null;
    if (focus && previous.isConnected) previous.focus({ preventScroll: true });
  }

  addButton(id, className) {
    const add = button('Add a reaction', className, () => this.showPicker(add));
    add.append(
      icon('M19.5 11a8 8 0 1 1-6.5-7.4M8 13.5c1.8 2 4.2 2 6 0M8 9h.01M14 9h.01M19 2v6M16 5h6'),
    );
    add.dataset.reactionAdd = id;
    add.setAttribute('aria-haspopup', 'dialog');
    add.setAttribute('aria-controls', this.choices.picker.id);
    add.setAttribute('aria-expanded', 'false');
    return add;
  }

  /** @param {HTMLButtonElement} anchor */
  showPicker(anchor) {
    if (anchor.disabled || anchor.getAttribute('aria-disabled') === 'true') return;
    if (this.anchor === anchor) return this.hide(true);
    this.hide();
    const { picker, search, category } = this.choices;
    this.anchor = anchor;
    search.value = '';
    category.value = 'popular';
    picker.hidden = false;
    anchor.setAttribute('aria-expanded', 'true');
    anchor.closest('.message-reactions')?.classList.add('picker-open');
    this.renderPicker();
    if (this.anchor) search.focus({ preventScroll: true });
  }
  renderPicker(moreResults = false) {
    const id = this.anchor?.dataset.reactionAdd;
    if (!id) return;
    const { search, category, results, resultStatus, more } = this.choices;
    this.resultLimit = moreResults ? this.resultLimit + PAGE : PAGE;
    const query = search.value.trim().toLocaleLowerCase();
    const choices = emojiChoices(query, category.value);
    const visible = choices.slice(0, this.resultLimit);
    resultStatus.hidden = !query;
    resultStatus.textContent = query
      ? searchSummary(choices.length, visible.length)
      : category.selectedOptions[0]?.textContent || '';
    results.replaceChildren(
      ...visible.map((item) => {
        const choice = button(item.name, 'emoji-choice', () => {
          if (this.anchor?.dataset.reactionAdd !== id) return;
          this.hide(true);
          this.actions.toggle(id, item.emoji);
        });
        choice.textContent = item.emoji;
        choice.dataset.emoji = item.emoji;
        choice.setAttribute(
          'aria-pressed',
          String(Boolean(this.actions.lookup(id, item.emoji)?.reacted)),
        );
        return choice;
      }),
    );
    more.hidden = choices.length <= visible.length;

    this.position();
  }

  leaveTooltip = () => {
    if (this.picking) return;
    clearTimeout(this.tooltipTimer);
    this.tooltipTimer = setTimeout(() => {
      const { tooltip } = this.people;
      if (!tooltip.matches(':hover, :focus-within') && !this.anchor?.matches(':hover, :focus'))
        this.hide();
    }, 160);
  };

  /** @param {HTMLButtonElement} pill @param {string} id @param {string} emoji */
  bindPill(pill, id, emoji) {
    const show = () => {
      if (this.picking) return;
      const reaction = this.actions.lookup(id, emoji);
      if (!reaction) return;
      if (this.anchor !== pill) this.hide();
      clearTimeout(this.tooltipTimer);
      this.anchor = pill;
      pill.setAttribute('aria-describedby', this.people.tooltip.id);
      this.renderTooltip(reaction);
    };
    pill.addEventListener('pointerenter', show);
    pill.addEventListener('focus', show);
    pill.addEventListener('pointerleave', this.leaveTooltip);
    pill.addEventListener('blur', this.leaveTooltip);
  }
  renderTooltip(reaction) {
    const { tooltip, tooltipPeople, tooltipEmoji } = this.people;
    tooltipEmoji.textContent = reaction.emoji;
    tooltipEmoji.setAttribute('aria-label', nameOf(reaction.emoji));
    const scroll = tooltipPeople.scrollTop,
      existing = new Map(
        [
          .../** @type {HTMLCollectionOf<HTMLLIElement>} The list holds only people. */ (
            tooltipPeople.children
          ),
        ].map((person) => [person.dataset.principal, person]),
      );

    const people = reaction.reactors.map(({ principal_id: id, name }) => {
      const current = existing.get(id);
      if (current?.dataset.name === name) return current;
      const entry = el('li', 'reaction-person');
      entry.dataset.principal = id;
      entry.dataset.name = name;
      entry.append(this.actions.avatar(name, id), el('span', 'reaction-person-name', name));
      return entry;
    });
    reconcileChildren(tooltipPeople, people);
    tooltipPeople.scrollTop = scroll;
    tooltip.hidden = false;
    this.position();
  }
}
