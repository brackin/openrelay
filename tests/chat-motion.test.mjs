import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChatMotion, getChatMotion } from '../public/chat-motion.js';

function fixture() {
  const events = new Map(),
    changes = new Map(),
    effects = [];
  const preference = {
    matches: false,
    addEventListener: (name, listener) => changes.set(name, listener),
  };
  const doc = {
    hidden: false,
    addEventListener: (name, listener) => events.set(name, listener),
    defaultView: {
      innerWidth: 1200,
      innerHeight: 800,
      matchMedia: () => preference,
      getSelection: () => null,
    },
  };
  const box = { top: 100, bottom: 160, left: 20, right: 400 };
  function element(id, target, bounds = box) {
    return {
      dataset: {},
      isConnected: true,
      getClientRects: () => [bounds],
      getBoundingClientRect: () => bounds,
      closest: () => null,
      animate(frames, options) {
        const effect = {
          id,
          target,
          frames,
          options,
          cancelled: false,
          finished: new Promise(() => {}),
          cancel() {
            this.cancelled = true;
          },
        };
        effects.push(effect);
        return effect;
      },
    };
  }
  function message(id, bounds = box) {
    const row = element(id, 'message', bounds);
    row.dataset.message = id;
    row.children = ['person-avatar', 'message-body'].map((target) => ({
      ...element(id, target),
      matches: (selector) => selector.includes('.' + target),
    }));
    row.querySelectorAll = () => row.children;
    return row;
  }
  let content = [];
  const container = {
    ownerDocument: doc,
    querySelectorAll: () => content,
    querySelector: () => null,
    contains: () => false,
  };
  const render = (ids, options = {}) => {
    content = ids.map((id) => (typeof id === 'string' ? message(id) : id));
    motion.messages(container, { context: 'team', ...options });
  };
  const motion = createChatMotion(doc);
  return { effects, preference, doc, events, changes, message, container, render, motion };
}

test('only newly appended messages animate; initial loads, history and rerenders stay still', () => {
  const f = fixture();
  f.render(['one'], { animate: true });
  assert.equal(f.effects.length, 0, 'the first render establishes a baseline');
  f.render(['one', 'two'], { animate: true });
  assert.deepEqual(
    f.effects.map((effect) => [effect.id, effect.target]),
    [
      ['two', 'person-avatar'],
      ['two', 'message-body'],
    ],
  );
  for (const effect of f.effects) {
    assert.deepEqual(effect.frames, [
      { opacity: 0, transform: 'translateY(3px) scale(0.98)' },
      { opacity: 1, transform: 'none' },
    ]);
    assert.equal(effect.options.duration, 240, '--motion-enter');
    assert.equal(effect.options.easing, 'cubic-bezier(0.23, 1, 0.32, 1)', '--ease-out-quint');
    assert.ok(!effect.options.delay, 'arrivals start immediately without a stagger');
    assert.ok(
      !effect.options.fill || effect.options.fill === 'none',
      'motion leaves no persistent transform on message content',
    );
  }
  f.render(['one', 'two'], { animate: true });
  assert.equal(f.effects.length, 2, 'replaced DOM nodes do not replay existing messages');
  f.render(['older', 'one', 'two']);
  f.render(['older', 'one', 'two'], { animate: true });
  assert.equal(f.effects.length, 2, 'loaded history becomes the baseline without animation');
  f.render(['other'], { context: 'direct', animate: true });
  assert.equal(f.effects.length, 2, 'changing conversations is not a new-message event');
  assert.equal(
    f.effects.some((effect) => effect.target === 'message'),
    false,
    'message articles remain stable reading and scroll anchors',
  );
});

test('hidden pages and reduced-motion preferences suppress and cancel effects without later replay', () => {
  const f = fixture();
  f.render(['one']);
  f.motion.open(f.message('panel'));
  assert.equal(f.effects.length, 1);
  f.doc.hidden = true;
  f.events.get('visibilitychange')();
  assert.equal(f.effects[0].cancelled, true);
  f.render(['one', 'two'], { animate: true });
  assert.equal(f.effects.length, 1);
  f.doc.hidden = false;
  f.events.get('visibilitychange')();
  f.render(['one', 'two'], { animate: true });
  assert.equal(f.effects.length, 1, 'background arrivals are not animated on a later refresh');
  f.motion.open(f.message('panel'));
  f.preference.matches = true;
  f.changes.get('change')();
  assert.equal(f.effects[1].cancelled, true);
  f.render(['one', 'two', 'three'], { animate: true });
  f.motion.open(f.message('panel'));
  assert.equal(f.effects.length, 2);
  f.preference.matches = false;
  f.motion.reset();
  f.render(['one', 'two', 'three'], { animate: true });
  assert.equal(f.effects.length, 2, 'identity reset starts with a clean baseline');
});

test('offscreen and disconnected content never animates', () => {
  const f = fixture();
  const offscreen = f.message('below', { top: 850, bottom: 900, left: 20, right: 400 });
  f.motion.open(offscreen);
  const detached = f.message('removed');
  detached.isConnected = false;
  f.motion.open(detached);
  const clipped = f.message('clipped');
  clipped.closest = () => ({ getBoundingClientRect: () => ({ top: 200, bottom: 700 }) });
  f.motion.open(clipped);
  assert.equal(f.effects.length, 0);
});

test('arrival children animate only when their message is visible and suppressed IDs never replay', () => {
  const f = fixture();
  f.render(['one']);
  const offscreen = f.message('below', { top: 850, bottom: 900, left: 20, right: 400 });
  const detached = f.message('removed');
  detached.isConnected = false;
  const clipped = f.message('clipped');
  clipped.closest = () => ({ getBoundingClientRect: () => ({ top: 200, bottom: 700 }) });
  f.render(['one', offscreen, detached, clipped], { animate: true });
  assert.equal(
    f.effects.length,
    0,
    'visible-looking child boxes cannot bypass their message visibility',
  );
  f.render(['one', 'below', 'removed', 'clipped'], { animate: true });
  assert.equal(f.effects.length, 0, 'scrolling or reconnecting old arrivals does not replay them');
  f.render(['one', 'below', 'removed', 'clipped', 'two', 'three'], { animate: true });
  assert.deepEqual(
    f.effects.filter((effect) => effect.target === 'message-body').map((effect) => effect.id),
    ['two', 'three'],
  );
});

test('text selection cancels running motion and suppressed arrivals never replay', () => {
  const f = fixture();
  f.render(['one']);
  f.render(['one', 'two'], { animate: true });
  f.doc.defaultView.getSelection = () => ({ isCollapsed: false });
  f.events.get('selectionchange')();
  assert.ok(
    f.effects.every((effect) => effect.cancelled),
    'selection cancels avatar and body motion',
  );
  f.render(['one', 'two', 'three'], { animate: true });
  f.motion.surface(f.message('picker'));
  assert.equal(f.effects.length, 2);
  f.doc.defaultView.getSelection = () => null;
  f.render(['one', 'two', 'three'], { animate: true });
  assert.equal(f.effects.length, 2, 'releasing a selection cannot replay arrivals');
  f.container.querySelector = (selector) => (selector.includes('[data-mention-id]') ? {} : null);
  f.render(['one', 'two', 'three', 'four'], { animate: true });
  assert.equal(f.effects.length, 2, 'a linked identity popover keeps the transcript still');
});

test('surface reopening replaces its own animation and close cancels immediately', () => {
  const f = fixture(),
    panel = f.message('menu');
  f.motion.surface(panel);
  f.motion.surface(panel, { from: 'top' });
  assert.equal(f.effects[0].cancelled, true);
  assert.equal(f.effects[1].cancelled, false);
  assert.equal(f.effects[1].frames[0].transform, 'translateY(-4px)');
  assert.equal(f.effects[1].options.duration, 200, '--motion-base');
  f.motion.stop(panel);
  assert.equal(f.effects[1].cancelled, true);
  assert.equal(
    getChatMotion(f.doc),
    getChatMotion(f.doc),
    'components reuse one document controller',
  );
});

test('the jump control rises once as it appears, brightens a growing count and stops when hidden', () => {
  const f = fixture(),
    button = f.message('jump'),
    count = f.message('count');
  button.querySelector = () => count;
  button.hidden = true;
  f.motion.arrivals(button, 0);
  button.hidden = false;
  f.motion.arrivals(button, 1);
  f.motion.arrivals(button, 1);
  f.motion.arrivals(button, 2);
  button.hidden = true;
  f.motion.arrivals(button, 0);
  assert.deepEqual(
    f.effects.map((effect) => effect.id),
    ['jump', 'count'],
  );
  assert.deepEqual(f.effects[0].frames, [
    { opacity: 0, transform: 'translateY(6px) scale(0.96)' },
    { opacity: 1, transform: 'none' },
  ]);
  assert.ok(
    f.effects[1].frames.every((frame) => !('transform' in frame)),
    'a growing count only brightens',
  );
  assert.ok(
    f.effects.every((effect) => effect.cancelled),
    'hiding stops it at once',
  );
});

test("this page's confirmed send firms up, or finishes an entrance still running", () => {
  const f = fixture();
  f.render(['one']);
  f.render(['one', 'sent'], { animate: true, settled: { id: 'sent', entered: null } });
  assert.deepEqual(
    f.effects.map((effect) => [effect.target, effect.frames, effect.options.duration]),
    [
      ['person-avatar', [{ opacity: 0.7 }, { opacity: 1 }], 120],
      ['message-body', [{ opacity: 0.7 }, { opacity: 1 }], 120],
    ],
  );
  f.render(['one', 'sent', 'quick'], { animate: true, settled: { id: 'quick', entered: 40 } });
  assert.deepEqual(
    f.effects.slice(2).map((effect) => [effect.frames[0].transform, effect.options.delay]),
    [
      ['translateY(3px) scale(0.98)', -40],
      ['translateY(3px) scale(0.98)', -40],
    ],
  );
});

test('a reaction pops, a count rolls, and navigation motion waits for the first input', () => {
  const f = fixture(),
    pill = f.message('pill'),
    count = f.message('count'),
    list = f.message('list'),
    panel = f.message('panel');
  f.motion.pop(pill);
  assert.deepEqual(
    f.effects[0].frames.map((frame) => frame.transform),
    ['scale(1)', 'scale(1.12)', 'scale(1)'],
  );
  f.motion.tick(count, -1);
  assert.equal(f.effects[1].frames[0].transform, 'translateY(-5px)');
  f.motion.swap(list);
  f.motion.slideIn(panel);
  assert.equal(f.effects.length, 2, 'a page opened from its address stays still');
  f.events.get('keydown')();
  f.motion.swap(list);
  f.motion.slideIn(panel);
  assert.deepEqual(
    f.effects.slice(2).map((effect) => [effect.id, effect.options.duration]),
    [
      ['list', 120],
      ['panel', 200],
    ],
  );
  assert.equal(f.effects[3].frames[0].transform, 'translateX(24px)');
  f.motion.reset();
  f.motion.swap(list);
  assert.equal(f.effects.length, 4, 'signing in again starts still');
  f.preference.matches = true;
  f.events.get('keydown')();
  f.motion.pop(pill);
  f.motion.slideIn(panel);
  assert.equal(f.effects.length, 4, 'reduced motion turns every effect off');
});
