import { test } from 'node:test';
import assert from 'node:assert/strict';
import { componentPage } from '../../helpers/browser.mjs';

async function fixture(t) {
  const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/styles/design-system.css"><link rel="stylesheet" href="/styles/message-mentions.css"><style>body{margin:0;padding:16px;font:16px var(--font)}textarea{position:fixed;bottom:16px;left:16px;width:calc(100% - 32px);height:80px;font:16px var(--font)}#topic{bottom:120px}#messages{max-width:500px}.message-text{white-space:pre-wrap}</style></head><body><div id="messages"></div><textarea id="topic" aria-label="Thread reply" data-context="topic"></textarea><textarea id="main" aria-label="Channel message" data-context="team"></textarea><script type="module">
  import {MentionComposer} from '/messages/message-mentions.js';
  const people=[{id:'owner',name:'Owner',kind:'owner',active:1},{id:'grok',name:'Grok Bot',kind:'agent',active:1},{id:'muse',name:'Muse',kind:'agent',active:1},{id:'zoe',name:'Zoë 🧪',kind:'human',active:1},{id:'inactive',name:'Inactive',kind:'agent',active:0}];
  window.fixture={people,allowed:['grok','muse','zoe','inactive'],selections:[],sent:[],controllers:{}};
  const f=window.fixture;
  for(const name of ['main','topic']){
    const input=document.getElementById(name);
    f.controllers[name]=new MentionComposer({input,getCandidates:()=>f.people.filter(person=>f.allowed.includes(person.id)),
      onSelect(person){f.selections.push(person.id);}});
    input.addEventListener('keydown',event=>{if(event.key==='Enter'&&!event.shiftKey&&!event.isComposing&&event.keyCode!==229){event.preventDefault();f.sent.push({text:input.value,selections:[...f.selections]});}});
  }
  </script></body></html>`;
  const page = await componentPage(t, html, { viewport: { width: 1000, height: 760 } });
  await page.waitForFunction(() => Boolean(window.fixture));
  return { page, main: page.locator('#main'), topic: page.locator('#topic') };
}

test('mention autocomplete filters members, accepts spaces and selects with Enter or Tab before the send handler', async (t) => {
  const { page, main } = await fixture(t);
  await main.pressSequentially('@');
  await page.locator('.mention-picker:not([hidden])').waitFor();
  assert.deepEqual(await page.locator('.mention-option-name').allTextContents(), [
    'Grok Bot',
    'Muse',
    'Zoë 🧪',
  ]);
  await main.pressSequentially('Grok B');
  assert.deepEqual(await page.locator('.mention-option-name').allTextContents(), ['Grok Bot']);
  await main.press('Enter');
  assert.equal(await main.inputValue(), '@Grok Bot ');
  assert.deepEqual(await page.evaluate(() => fixture.selections), ['grok']);
  assert.deepEqual(await page.evaluate(() => fixture.sent), []);
  await main.press('Enter');
  assert.equal(await page.evaluate(() => fixture.sent.length), 1);
  await main.fill('@');
  await main.press('ArrowDown');
  await main.press('Tab');
  assert.equal(await main.inputValue(), '@Muse ');
  assert.equal(await main.evaluate((element) => element === document.activeElement), true);
  assert.deepEqual(await page.evaluate(() => fixture.selections), ['grok', 'muse']);
  await main.fill('@No one');
  assert.equal(await page.locator('.mention-picker:visible').count(), 0);
});

test('an arrow key pressed before the caret settles keeps its highlighted mention', async (t) => {
  const { page, main } = await fixture(t);
  await main.focus();
  // The input and the arrow key run before the caret's selectionchange, which comes later.
  await page.evaluate(() => {
    const input = document.getElementById('main');
    input.value = '@';
    input.setSelectionRange(1, 1);
    input.dispatchEvent(
      new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '@' }),
    );
    fixture.firstOption = document.querySelector('.mention-option');
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
    );
  });
  assert.equal(
    await page.evaluate(() => {
      document.dispatchEvent(new Event('selectionchange'));
      return fixture.firstOption === document.querySelector('.mention-option');
    }),
    true,
    'the caret settling should reuse identical suggestions',
  );
  assert.equal(
    await page.locator('[role="option"][aria-selected="true"] .mention-option-name').textContent(),
    'Muse',
  );
  await main.press('Tab');
  assert.equal(await main.inputValue(), '@Muse ');
});

test('ordinary typing skips the mention roster until autocomplete opens', async (t) => {
  const { page, main } = await fixture(t);
  await main.evaluate((input) => {
    const composer = fixture.controllers.main;
    const candidates = composer.getCandidates;
    fixture.lookups = 0;
    composer.getCandidates = () => {
      fixture.lookups++;
      return candidates();
    };
    input.addEventListener('input', () => composer.sync());
  });
  await main.pressSequentially('Hello team ');
  assert.equal(await page.evaluate(() => fixture.lookups), 0);
  await main.pressSequentially('@Mu');
  await main.press('Tab');
  assert.equal(await main.inputValue(), 'Hello team @Muse ');
});

test('the same people listed in another order keep suggestions open; a changed roster closes them', async (t) => {
  const { page, main } = await fixture(t);
  await main.pressSequentially('@');
  await page.locator('.mention-picker:not([hidden])').waitFor();
  await page.evaluate(() => {
    fixture.people.reverse();
    fixture.controllers.main.sync();
  });
  assert.equal(await page.locator('.mention-picker:visible').count(), 1);
  await page.evaluate(() => {
    fixture.allowed = fixture.allowed.filter((id) => id !== 'zoe');
    fixture.controllers.main.sync();
  });
  assert.equal(await page.locator('.mention-picker:visible').count(), 0);
});

test('literal paste never selects anyone, while chosen names with Unicode select their person', async (t) => {
  const { page, main } = await fixture(t);
  await main.focus();
  await page.evaluate(() => {
    const input = document.getElementById('main');
    input.value = '@Muse';
    input.dispatchEvent(
      new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: '@Muse' }),
    );
  });
  assert.deepEqual(await page.evaluate(() => fixture.selections), []);
  assert.equal(await page.locator('.mention-picker:visible').count(), 0);
  await main.fill('Ask ');
  await main.pressSequentially('@Mu');
  await main.press('Tab');
  assert.equal(await main.inputValue(), 'Ask @Muse ');
  await main.fill('@Zo');
  await main.press('Enter');
  assert.equal(await main.inputValue(), '@Zoë 🧪 ');
  assert.deepEqual(await page.evaluate(() => fixture.selections), ['muse', 'zoe']);
});

test('context changes, IME and Escape cannot select stale mentions; mobile suggestions remain within the viewport', async (t) => {
  const { page, main, topic } = await fixture(t);
  await page.setViewportSize({ width: 320, height: 560 });
  await main.pressSequentially('@');
  const picker = page.locator('.mention-picker:visible');
  await picker.waitFor();
  // Selection changes rebuild options; measure the picker and its option in
  // one browser turn rather than racing a detached option between calls.
  const { bounds, optionHeight } = await picker.evaluate((element) => ({
    bounds: element.getBoundingClientRect().toJSON(),
    optionHeight: element.querySelector('.mention-option').getBoundingClientRect().height,
  }));
  assert.ok(
    bounds.x >= 0 &&
      bounds.y >= 0 &&
      bounds.x + bounds.width <= 320 &&
      bounds.y + bounds.height <= 560,
  );
  assert.ok(optionHeight >= 44);
  await main.press('Escape');
  assert.equal(await page.locator('.mention-picker:visible').count(), 0);
  assert.deepEqual(await page.evaluate(() => fixture.selections), []);
  await main.pressSequentially('M');
  await page.locator('.mention-picker:visible').waitFor();
  await page.evaluate(() => {
    const input = document.getElementById('main');
    input.dataset.context = 'projects';
    input.value = '';
    fixture.allowed = [];
    fixture.controllers.main.sync();
  });
  assert.equal(await page.locator('.mention-picker:visible').count(), 0);
  await main.pressSequentially('@');
  assert.equal(
    await page.locator('.mention-picker:visible').count(),
    0,
    'no candidates in a direct or unavailable conversation',
  );
  await page.evaluate(() => {
    fixture.allowed = ['muse', 'grok'];
    fixture.controllers.topic.sync();
  });
  await topic.pressSequentially('@Mu');
  await topic.dispatchEvent('compositionstart');
  await topic.dispatchEvent('keydown', { key: 'Enter', isComposing: true, keyCode: 229 });
  assert.deepEqual(await page.evaluate(() => fixture.selections), []);
  await topic.dispatchEvent('compositionend');
  await page.locator('.mention-picker:visible').waitFor();
  await topic.press('Tab');
  assert.deepEqual(await page.evaluate(() => fixture.selections), ['muse']);
  await page.evaluate(() => fixture.controllers.topic.close());
  assert.equal(await page.locator('#topic').getAttribute('aria-expanded'), 'false');
});

test('a long list takes the roomier side of its input and never covers it', async (t) => {
  const { page, main } = await fixture(t);
  await page.setViewportSize({ width: 320, height: 420 });
  const picker = page.locator('.mention-picker:visible');
  await page.evaluate(() => {
    for (let index = 0; index < 20; index++) {
      const id = 'agent-' + index;
      fixture.people.push({ id, name: 'Agent ' + index, kind: 'agent', active: 1 });
      fixture.allowed.push(id);
    }
  });
  for (const bottom of [16, 130, 200, 300]) {
    await main.evaluate((input, value) => (input.style.bottom = value + 'px'), bottom);
    await main.fill('');
    await main.pressSequentially('@');
    await picker.waitFor();
    const list = await picker.boundingBox(),
      input = await main.boundingBox();
    assert.ok(
      list.y + list.height <= input.y || list.y >= input.y + input.height,
      `the list covers its input ${bottom}px from the bottom`,
    );
    assert.ok(list.y >= 0 && list.y + list.height <= 420, `the list is cut off at ${bottom}px`);
    await main.press('Escape');
  }
});
