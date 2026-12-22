// @ts-check
// Keep a person copying text or choosing a reaction in place while updates land.
export function hasTranscriptInteraction(pane) {
  const selection = pane.ownerDocument.defaultView?.getSelection();
  return Boolean(
    (selection &&
      !selection.isCollapsed &&
      (pane.contains(selection.anchorNode) || pane.contains(selection.focusNode))) ||
    pane.querySelector(
      '[data-reaction-add][aria-expanded="true"],[data-receipt-message][aria-expanded="true"],[data-reaction-emoji][aria-describedby],[data-mention-id][aria-expanded="true"]',
    ),
  );
}

// Whether an element shows within the window and, in a transcript, within its pane.
/** @param {Element} element @param {Window} view */
function inView(element, view) {
  const bounds = element.getBoundingClientRect(),
    pane = element.closest('.message-scroll,.topic-scroll')?.getBoundingClientRect();
  return (
    bounds.bottom > Math.max(0, pane?.top ?? 0) &&
    bounds.top < Math.min(view.innerHeight, pane?.bottom ?? view.innerHeight) &&
    bounds.right > 0 &&
    bounds.left < view.innerWidth
  );
}

// The motion tokens in design-system.css, read once; the defaults here match them.
const DURATIONS = /** @type {const} */ ({
  fast: ['--motion-fast', 120],
  base: ['--motion-base', 200],
  enter: ['--motion-enter', 240],
});
const EASE = 'cubic-bezier(0.23, 1, 0.32, 1)';
/** @param {Document} doc */
function readTokens(doc) {
  const style = doc.documentElement && doc.defaultView?.getComputedStyle?.(doc.documentElement);
  const tokens = { fast: 120, base: 200, enter: 240, ease: EASE };
  for (const [name, [property, fallback]] of Object.entries(DURATIONS)) {
    const value = parseFloat(style?.getPropertyValue(property) || '');
    tokens[/** @type {keyof typeof DURATIONS} */ (name)] = Number.isFinite(value)
      ? value
      : fallback;
  }
  tokens.ease = style?.getPropertyValue('--ease-out-quint').trim() || EASE;
  return tokens;
}

// New items rise 3px and grow from 98% as they fade in; a confirmed send only firms up.
const ENTER_FRAMES = [
  { opacity: 0, transform: 'translateY(3px) scale(0.98)' },
  { opacity: 1, transform: 'none' },
];
const CONFIRM_FRAMES = [{ opacity: 0.7 }, { opacity: 1 }];

// The page's stylesheets as one constructed sheet, for a closing panel's stand-in.
/** @type {WeakMap<Document, CSSStyleSheet>} */
const pageSheets = new WeakMap();
/** @param {Document} doc */
function pageSheet(doc) {
  let sheet = pageSheets.get(doc);
  if (!sheet) {
    const view = /** @type {Window & typeof globalThis} A page's document has its window. */ (
      doc.defaultView
    );
    sheet = new view.CSSStyleSheet();
    const rules = [...doc.styleSheets].flatMap((item) => {
      try {
        return [...item.cssRules].map((rule) => rule.cssText);
      } catch {
        return [];
      }
    });
    sheet.replaceSync(rules.join('\n'));
    pageSheets.set(doc, sheet);
  }
  return sheet;
}

// Chat, mentions and notifications share one preference/visibility lifecycle.
const controllers = new WeakMap();
export function getChatMotion(doc = document) {
  if (!controllers.has(doc)) controllers.set(doc, createChatMotion(doc));
  return controllers.get(doc);
}

// Motion is presentation only: it never moves scroll containers or delays input. Only transform
// and opacity animate, and nothing does on a first render, a history page or a reload.
export function createChatMotion(doc = document) {
  const view = /** @type {Window} A page's document always has its window. */ (doc.defaultView),
    preference = view.matchMedia('(prefers-reduced-motion: reduce)');
  /** @type {ReturnType<typeof readTokens> | null} */ let tokens = null;
  const token = () => (tokens ||= readTokens(doc));
  let lists = new WeakMap(),
    counts = new WeakMap(),
    // Navigation motion (panels, changing conversation) waits for the person's first input, so
    // a page that opens a conversation or thread from its address stays still.
    armed = false;
  const active = new Map();
  const selecting = () => {
    const selection = view.getSelection?.();
    return Boolean(selection && !selection.isCollapsed);
  };
  function stop(element) {
    active.get(element)?.cancel();
    active.delete(element);
  }
  function cancel() {
    for (const animation of active.values()) animation.cancel();
    active.clear();
  }
  // Motion waits for a shown page, no reduced-motion preference and no text selection.
  const quiet = () => doc.hidden || preference.matches || selecting();
  function visible(element) {
    if (
      quiet() ||
      !element?.isConnected ||
      !element.getClientRects().length ||
      typeof element.animate !== 'function'
    )
      return false;
    return inView(element, view);
  }
  /**
   * @typedef {number | { duration: number, delay: number }} Timing A duration in ms, or one with
   *   a start delay (negative to resume an entrance part way through).
   * @param {Element} element @param {Keyframe[]} frames @param {Timing} timing
   */
  function play(element, frames, timing) {
    const { duration, delay } =
      typeof timing === 'number' ? { duration: timing, delay: 0 } : timing;
    stop(element);
    if (!visible(element)) return;
    const animation = element.animate(frames, { duration, delay, easing: token().ease });
    active.set(element, animation);
    const release = () => {
      if (active.get(element) === animation) active.delete(element);
    };
    animation.finished.then(release, release);
  }
  // Keep the measured row and unread rail still. Only its contents settle into place, so a
  // concurrent refresh cannot capture a moving scroll anchor.
  /** @param {Element} row @param {Keyframe[]} frames @param {Timing} timing */
  function playContents(row, frames, timing) {
    for (const content of row.querySelectorAll(':scope > .person-avatar,:scope > .message-body'))
      play(content, frames, timing);
  }
  // How far a row's entrance has run, in ms, or null when it is not entering.
  /** @param {Element | null} row */
  function entering(row) {
    const body = row?.querySelector(':scope > .message-body'),
      time = body && active.get(body)?.currentTime;
    return typeof time === 'number' ? time : null;
  }
  /**
   * Rows new since the last render of the same conversation enter. The settled row replaced this
   * page's own pending send in place: it only firms up to full opacity, or, confirmed while the
   * pending row was still entering, finishes that entrance.
   * @typedef {{ id: string, entered: number | null }} Settled
   * @param {Element} container
   * @param {{ context: unknown, animate?: boolean, settled?: Settled | null }} options
   */
  function messages(container, { context, animate = false, settled = null }) {
    const elements = /** @type {HTMLElement[]} Rows are HTML elements. */ ([
        ...container.querySelectorAll('.message[data-message]'),
      ]),
      previous = lists.get(container);
    lists.set(container, {
      context,
      ids: new Set(elements.map((element) => element.dataset.message)),
    });
    if (
      !animate ||
      !previous ||
      previous.context !== context ||
      hasTranscriptInteraction(container)
    )
      return;
    enterRows(
      elements.filter((element) => !previous.ids.has(element.dataset.message)),
      settled,
    );
  }
  /** @param {HTMLElement[]} rows @param {Settled | null} settled */
  function enterRows(rows, settled) {
    for (const row of rows) {
      if (!visible(row)) continue;
      const entered = settled && settled.id === row.dataset.message ? settled.entered : 0;
      if (entered === null) playContents(row, CONFIRM_FRAMES, token().fast);
      else
        playContents(row, ENTER_FRAMES, {
          duration: token().enter,
          delay: entered ? -entered : 0,
        });
    }
  }
  // This page's own send, appearing at once in its final place.
  /** @param {Element} row */
  function enter(row) {
    const pane = row.closest('.message-scroll,.topic-scroll');
    if (pane && !hasTranscriptInteraction(pane)) playContents(row, ENTER_FRAMES, token().enter);
  }
  function open(panel) {
    play(panel, [{ opacity: 0.65 }, { opacity: 1 }], token().fast);
  }
  // A few pixels establish floating layers: menus settle toward their anchor as they fade in.
  function surface(panel, { from = 'bottom' } = {}) {
    play(
      panel,
      [
        { opacity: 0, transform: `translateY(${from === 'top' ? -4 : 4}px)` },
        { opacity: 1, transform: 'none' },
      ],
      token().base,
    );
  }
  // A quiet line leaving fades and sinks the few pixels it rose, then done() takes it away; at
  // once when it cannot move. Stopping it, as reusing the element does, calls done() too.
  /** @param {Element} element @param {() => void} done */
  function fadeOut(element, done) {
    stop(element);
    if (!visible(element)) {
      done();
      return;
    }
    const animation = element.animate(
      [
        { opacity: 1, transform: 'none' },
        { opacity: 0, transform: 'translateY(4px)' },
      ],
      { duration: token().base, easing: token().ease, fill: 'forwards' },
    );
    active.set(element, animation);
    const finish = () => {
      if (active.get(element) === animation) active.delete(element);
      done();
    };
    animation.finished.then(finish, finish);
  }
  // The floating jump control rises into place when it appears; a growing count only brightens.
  /** @param {HTMLElement} button @param {number} count */
  function arrivals(button, count) {
    const previous = counts.get(button) || { count: 0, shown: false },
      shown = !button.hidden;
    counts.set(button, { count, shown });
    if (!shown) {
      stop(button);
      const number = button.querySelector('[data-jump-count]');
      if (number) stop(number);
      return;
    }
    if (!previous.shown)
      play(
        button,
        [
          { opacity: 0, transform: 'translateY(6px) scale(0.96)' },
          { opacity: 1, transform: 'none' },
        ],
        token().base,
      );
    else if (count > previous.count) open(button.querySelector('[data-jump-count]') || button);
  }
  // A reaction you added pops once: 1, 1.12, then back.
  /** @param {Element} pill */
  function pop(pill) {
    play(
      pill,
      [
        { transform: 'scale(1)' },
        { transform: 'scale(1.12)', offset: 0.4 },
        { transform: 'scale(1)' },
      ],
      token().enter,
    );
  }
  // A changed count rolls in from the direction it moved.
  /** @param {Element} number @param {number} direction */
  function tick(number, direction) {
    play(
      number,
      [
        { opacity: 0, transform: `translateY(${direction > 0 ? 5 : -5}px)` },
        { opacity: 1, transform: 'none' },
      ],
      token().base,
    );
  }
  // Another conversation's transcript replaces the last one with a short crossfade.
  /** @param {Element} list */
  function swap(list) {
    if (armed) play(list, [{ opacity: 0 }, { opacity: 1 }], token().fast);
  }
  // A side panel slides in from the right edge.
  /** @param {Element} panel */
  function slideIn(panel) {
    if (armed)
      play(
        panel,
        [
          { opacity: 0, transform: 'translateX(24px)' },
          { opacity: 1, transform: 'none' },
        ],
        token().base,
      );
  }
  // A closing panel is hidden at once, so the page and its tests see it gone at once. An inert
  // copy in a closed shadow root slides out over where it was. Call it before hiding the panel.
  /** @param {HTMLElement} panel */
  function slideOut(panel) {
    if (!armed || !visible(panel) || typeof doc.body?.attachShadow !== 'function') return;
    const bounds = panel.getBoundingClientRect(),
      host = doc.createElement('div'),
      frame = doc.createElement('div'),
      copy = /** @type {HTMLElement} A clone has its original's tag. */ (panel.cloneNode(true));
    const shadow = host.attachShadow({ mode: 'closed' });
    try {
      shadow.adoptedStyleSheets = [pageSheet(doc)];
    } catch {
      return;
    }
    host.setAttribute('aria-hidden', 'true');
    host.inert = true;
    host.style.cssText = `position:fixed;left:${bounds.left}px;top:${bounds.top}px;width:${bounds.width}px;height:${bounds.height}px;z-index:var(--z-hover-tools);pointer-events:none;overflow:hidden`;
    // The copy keeps the workspace's spacing variables and the layout rules under it.
    frame.className = doc.querySelector('#workspace')?.className || 'workspace';
    frame.style.cssText = 'display:block;height:100%';
    copy.style.cssText = 'height:100%';
    frame.append(copy);
    shadow.append(frame);
    doc.body.append(host);
    const animation = host.animate(
      [
        { opacity: 1, transform: 'none' },
        { opacity: 0, transform: 'translateX(24px)' },
      ],
      { duration: token().base, easing: token().ease },
    );
    active.set(host, animation);
    const remove = () => {
      active.delete(host);
      host.remove();
    };
    animation.finished.then(remove, remove);
  }
  function arm() {
    armed = true;
  }
  function reset() {
    lists = new WeakMap();
    counts = new WeakMap();
    armed = false;
    cancel();
  }
  for (const name of ['pointerdown', 'keydown'])
    doc.addEventListener(name, arm, { capture: true, passive: true });
  preference.addEventListener('change', () => {
    if (preference.matches) cancel();
  });
  doc.addEventListener('visibilitychange', () => {
    if (doc.hidden) cancel();
  });
  doc.addEventListener('selectionchange', () => {
    if (selecting()) cancel();
  });
  return {
    messages,
    enter,
    entering,
    open,
    surface,
    fadeOut,
    arrivals,
    pop,
    tick,
    swap,
    slideIn,
    slideOut,
    stop,
    reset,
    reduced: () => preference.matches,
    // Whether the person has used the page since it loaded, so a change can be shown moving.
    armed: () => armed,
  };
}
