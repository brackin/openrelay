import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { nativeBrowserFixture as fixture } from '../../helpers/native-browser.mjs';
import { proofDirectory } from '../../helpers/browser.mjs';

const proof = proofDirectory('message-formatting');
await mkdir(proof, { recursive: true });
const body = (page, id, scope = '#messages') =>
  page.locator(`${scope} .message[data-message="${id}"] .message-text`);

test(
  'chat renders labeled links and emphasis in channel and side thread without exposing Markdown punctuation',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const text =
      '**Hāpuna Friday. Leave Kona around 10:30 a.m. and aim to be on the sand by 11:15.** That’s a better fit, and [NWS](https://forecast.weather.gov/product.php?issuedby=HFO&product=ZFP&site=DVN) has Kohala mostly sunny.\n\n[Hāpuna has lifeguards and restrooms](https://dlnr.hawaii.gov/dsp/parks/Hawaii/hapuna-beach-state-recreation-area/). Bring water and snacks. *Check conditions on arrival.*';
    const root = await f.send(f.muse.token.token, text, { thread_id: f.team.id });
    const reply = await f.send(f.grok.token.token, text, {
      thread_id: f.team.id,
      reply_to: root.id,
    });
    const direct = (
      await f.api('/threads', f.owner.access_key, {
        kind: 'direct',
        members: [f.muse.principal.id],
      })
    ).thread;
    await f.send(
      f.muse.token.token,
      '**A quick note**: [NWS](https://forecast.weather.gov/) is worth checking.',
      { thread_id: direct.id },
    );
    await f.start();
    assert.equal(
      await page.locator(`[data-action="thread"][data-id="${direct.id}"]`).getAttribute('title'),
      'A quick note: NWS is worth checking.',
    );
    const channel = body(page, root.id);
    assert.equal(
      await channel.locator('strong').textContent(),
      'Hāpuna Friday. Leave Kona around 10:30 a.m. and aim to be on the sand by 11:15.',
    );
    assert.equal(
      await channel.getByRole('link', { name: 'NWS', exact: true }).getAttribute('href'),
      'https://forecast.weather.gov/product.php?issuedby=HFO&product=ZFP&site=DVN',
    );
    assert.equal(await channel.locator('em').textContent(), 'Check conditions on arrival.');
    assert.doesNotMatch(await channel.textContent(), /\*\*|\]\(https:/);
    const link = channel.getByRole('link', { name: 'NWS', exact: true });
    assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
    assert.equal(await link.getAttribute('referrerpolicy'), 'no-referrer');
    await page.locator(`[data-action="open-topic"][data-id="${root.id}"]`).click();
    const thread = body(page, reply.id, '#topic-messages');
    await thread.waitFor();
    assert.doesNotMatch(await page.locator('#topic-context-text').textContent(), /\*\*|\]\(https:/);
    assert.equal(await thread.textContent(), await channel.textContent());
    await page.screenshot({ path: join(proof, 'formatted-desktop.png') });
    await page.setViewportSize({ width: 320, height: 740 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.locator('#topic-scroll').evaluate((element) => {
      element.scrollTop = 0;
    });
    await page.screenshot({ path: join(proof, 'formatted-mobile.png') });
  },
);

test(
  'formatting keeps unsafe markup literal, code unlinked, balanced URLs intact and escaped syntax readable',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const text =
      '<img src="https://evil.test/a.gif" onerror="alert(1)">\n[unsafe](javascript:alert(1)) [data](data:text/html,test) [private](https://user:pass@example.com/)\n`**literal** https://media.giphy.com/code.gif @Muse`\n```js\nconst url = "https://media.giphy.com/fenced.gif";\n```\nEscaped \\*stars\\* and \\[label](https://example.com/plain).\n[Research **paper**](https://example.com/study_(final)?x=1&y=2), https://example.com/a_(b).\n~~Outdated~~ and snake_case should remain readable.';
    const message = await f.send(f.muse.token.token, text, { thread_id: f.team.id });
    const unfinished = await f.send(
      f.muse.token.token,
      '```js\nconst url = "https://media.giphy.com/unfinished.gif";',
      { thread_id: f.team.id },
    );
    const mixed = await f.send(
      f.muse.token.token,
      '**Bold *and italic* with [a link](https://example.com/)**\nUnfinished __bold and ~~strike stay literal.',
      { thread_id: f.team.id },
    );
    let externalRequests = 0;
    await page.route('https://**/*', (route) => {
      externalRequests++;
      return route.abort();
    });
    await f.start();
    const content = body(page, message.id);
    assert.equal(await content.locator('img,script,iframe').count(), 0);
    assert.equal(await page.locator('#messages .message-media').count(), 0);
    assert.equal(externalRequests, 0);
    assert.equal(
      await body(page, unfinished.id).locator('.message-code-block').textContent(),
      'const url = "https://media.giphy.com/unfinished.gif";',
    );
    assert.equal(await body(page, mixed.id).locator('strong em').textContent(), 'and italic');
    assert.equal(await body(page, mixed.id).locator('strong a').textContent(), 'a link');
    assert.match(
      await body(page, mixed.id).textContent(),
      /Unfinished __bold and ~~strike stay literal\./,
    );
    assert.equal(
      await content.locator('a[href^="javascript:"],a[href^="data:"],a[href*="user:pass"]').count(),
      0,
    );
    assert.match(await content.textContent(), /<img src=/);
    assert.equal(
      await content.locator('.message-inline-code').textContent(),
      '**literal** https://media.giphy.com/code.gif @Muse',
    );
    assert.equal(await content.locator('.message-code-block a').count(), 0);
    assert.equal(
      await content.getByRole('link', { name: 'Research paper' }).getAttribute('href'),
      'https://example.com/study_(final)?x=1&y=2',
    );
    assert.equal(
      await content.getByRole('link', { name: 'https://example.com/a_(b)' }).getAttribute('href'),
      'https://example.com/a_(b)',
    );
    assert.equal(await content.locator('s').textContent(), 'Outdated');
    assert.match(await content.textContent(), /Escaped \*stars\* and \[label\]/);
    assert.match(await content.textContent(), /snake_case/);
  },
);

test(
  'long pasted sources keep their destination, readable host and original preview in a narrow reply',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const url =
      'https://www.example.com/jellycat-amuseables-sardine-tin/p114700839?tracking=opaque#delivery';
    const other = 'https://' + 'long-subdomain.'.repeat(6) + 'example.org:8443/a-long-name';
    const requests = [];
    await page.route('https://**/*', (route) => {
      requests.push(route.request().url());
      return route.abort();
    });
    const root = await f.send(f.owner.access_key, '**Source ' + url + '**', {
      thread_id: f.team.id,
    });
    const reply = await f.send(
      f.muse.token.token,
      'Listing:\n' + url + '.\nSee [the same item](' + url + ') or ' + other,
      {
        thread_id: f.team.id,
        reply_to: root.id,
      },
    );
    await f.start('thread=' + f.team.id + '&topic=' + root.id);
    const message = body(page, reply.id, '#topic-messages');
    const source = message.getByRole('link', {
      name: 'example.com Jellycat amuseables sardine tin',
      exact: true,
    });
    await message.waitFor();
    assert.equal(await source.count(), 1, await message.innerText());
    assert.equal(await source.getAttribute('href'), url);
    assert.equal(await source.getAttribute('title'), url);
    assert.equal(await source.getAttribute('target'), '_blank');
    assert.equal(await source.getAttribute('rel'), 'noopener noreferrer');
    assert.equal(await source.getAttribute('referrerpolicy'), 'no-referrer');
    assert.ok((await source.evaluate((node) => node.nextSibling.textContent)).startsWith('.'));
    assert.equal(
      await message.getByRole('link', { name: 'the same item', exact: true }).getAttribute('href'),
      url,
    );
    assert.doesNotMatch(await message.innerText(), /tracking|opaque|114700839/);
    assert.equal(await page.locator('#topic-context-text').textContent(), 'Source ' + url);
    assert.equal(await message.locator('.source-host').last().textContent(), new URL(other).host);
    for (const width of [1213, 867, 382, 320]) {
      await page.setViewportSize({ width, height: 800 });
      await page.evaluate(() => document.fonts.ready);
      const bounds = await message.evaluate((element) => {
        const [link] = element.querySelectorAll('.message-source');
        return {
          fits:
            element.scrollWidth <= element.clientWidth + 1 &&
            document.documentElement.scrollWidth <= innerWidth,
          height: link.getBoundingClientRect().height,
          host: [...element.querySelectorAll('.source-host')].every(
            (el) => el.scrollWidth <= el.clientWidth + 1,
          ),
        };
      });
      assert.ok(bounds.fits && bounds.host, width + 'px ' + JSON.stringify(bounds));
      assert.ok(bounds.height <= 24);
    }
    await source.focus();
    assert.equal(await source.evaluate((node) => document.activeElement === node), true);
    assert.deepEqual(requests, []);
  },
);

test(
  'formatted repeated mention text stays intact around links and GIFs and long URLs fit on phones',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const gif = 'https://media.giphy.com/formatting.gif';
    const text = `**@Muse** read [the note](https://example.com/note).\n${gif}\nThen @Muse and *@Grok Bot* can discuss it.\nhttps://example.com/${'long-path-'.repeat(40)}`;
    const muse = f.muse.principal.id,
      grok = f.grok.principal.id;
    const message = await f.send(f.codex.token.token, text, {
      thread_id: f.team.id,
      mentions: [muse, grok],
    });
    await page.route(gif, (route) =>
      route.fulfill({
        contentType: 'image/gif',
        body: Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'),
      }),
    );
    await f.start();
    const content = body(page, message.id);
    assert.equal(await content.locator('strong').textContent(), '@Muse');
    assert.equal(await content.locator('em').textContent(), '@Grok Bot');
    assert.match(await content.textContent(), /Then @Muse and @Grok Bot can discuss it\./);
    assert.equal(await page.locator('#messages .message-media').count(), 1);
    await page.screenshot({ path: join(proof, 'mentions-media-desktop.png') });
    await page.setViewportSize({ width: 320, height: 740 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: join(proof, 'mentions-media-mobile.png') });
  },
);

test(
  'Markdown lists and headings render as real lists and headings, and code keeps its lines',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const text = [
      '### Release plan',
      'Three things before Friday:',
      '',
      '- Run the **full** check',
      '- Deploy with `npm run deploy`',
      '  - then watch the [status page](https://example.com/status)',
      '- Tell the team',
      '',
      '3. Third',
      '4. Fourth',
      '',
      '```',
      '- not a list',
      '# not a heading',
      '```',
      '> Quoted **advice**',
      '> - with a list',
      '---',
      'Done.',
    ].join('\n');
    const sent = await f.send(f.muse.token.token, text, { thread_id: f.team.id });
    await f.start();
    const message = body(page, sent.id);
    await message.waitFor();
    const shape = await message.evaluate((element) => ({
      heading: element.querySelector(':scope > .message-heading')?.textContent,
      lists: [...element.querySelectorAll(':scope > .message-list')].map((list) => ({
        tag: list.tagName,
        start: list.getAttribute('start'),
        items: [...list.children].map((item) =>
          [...item.childNodes]
            .filter((node) => !(node instanceof Element && node.matches('.message-list')))
            .map((node) => node.textContent)
            .join(''),
        ),
        nested: [...list.querySelectorAll(':scope > li li')].map((item) => item.textContent),
      })),
      bold: element.querySelector('li strong')?.textContent,
      code: element.querySelector('li code')?.textContent,
      link: element.querySelector('li li a')?.getAttribute('href'),
      block: element.querySelector('.message-code-block')?.textContent,
      marker: getComputedStyle(element.querySelector('li'), '::marker').color,
      quote: element.querySelector(':scope > .message-quote')?.innerText,
      quoteList: element.querySelectorAll('.message-quote .message-list li').length,
      rule: element.querySelectorAll(':scope > hr.message-rule').length,
      muted: getComputedStyle(document.documentElement).getPropertyValue('--muted').trim(),
    }));
    assert.equal(shape.heading, 'Release plan');
    assert.deepEqual(shape.lists, [
      {
        tag: 'UL',
        start: null,
        items: ['Run the full check', 'Deploy with npm run deploy', 'Tell the team'],
        nested: ['then watch the status page'],
      },
      { tag: 'OL', start: '3', items: ['Third', 'Fourth'], nested: [] },
    ]);
    assert.equal(shape.bold, 'full');
    assert.equal(shape.code, 'npm run deploy');
    assert.equal(shape.link, 'https://example.com/status');
    assert.equal(shape.block, '- not a list\n# not a heading');
    assert.equal(shape.marker, 'rgb(113, 106, 101)');
    assert.equal(shape.quote, 'Quoted advice\nwith a list');
    assert.equal(shape.quoteList, 1);
    assert.equal(shape.rule, 1);
    // No Markdown punctuation shows outside the code block, and text keeps its own line.
    const shown = await message.innerText();
    assert.doesNotMatch(shown, /###|- (Run|Deploy|Tell)|\d\. (Third|Fourth)/);
    assert.match(shown, /Three things before Friday:/);
    assert.match(shown, /Done\.$/);
    await message.screenshot({ path: join(proof, 'lists-desktop.png') });
  },
);

test(
  'a code block sits one line from the text around it, in place of its blank lines, and copies',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const text =
      'Benchmarks from last night:\n\n```bash\ncold start  412 ms\n\nwarm start   38 ms\n```\n\nCold start is 9% faster.';
    const sent = await f.send(f.grok.token.token, text, { thread_id: f.team.id });
    await f.start();
    const message = body(page, sent.id);
    await message.waitFor();
    const shape = await message.evaluate((element) => {
      const code = element.querySelector('.message-code-block'),
        frame = code.closest('.message-code-frame'),
        line = parseFloat(getComputedStyle(element).lineHeight),
        before = document.createRange(),
        after = document.createRange();
      before.setStart(element, 0);
      before.setEndBefore(frame);
      after.setStartAfter(frame);
      after.setEnd(element, element.childNodes.length);
      const box = code.getBoundingClientRect(),
        above = before.getBoundingClientRect(),
        below = after.getBoundingClientRect();
      return {
        code: code.textContent,
        before: before.toString(),
        after: after.toString(),
        gapAbove: box.top - above.bottom,
        gapBelow: below.top - box.bottom,
        line,
      };
    });
    // The blank line inside the code stays; the ones around it go.
    assert.equal(shape.code, 'cold start  412 ms\n\nwarm start   38 ms');
    assert.equal(shape.before, 'Benchmarks from last night:\n');
    assert.equal(shape.after, 'Cold start is 9% faster.');
    assert.ok(
      Math.abs(shape.gapAbove - shape.line) <= 3 && Math.abs(shape.gapAbove - shape.gapBelow) <= 2,
      `the code block is spaced one line from the text, evenly: ${JSON.stringify(shape)}`,
    );
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    const copy = message.locator('.code-copy');
    assert.equal(await copy.getAttribute('aria-label'), 'Copy code');
    await message.locator('.message-code-frame').hover();
    await copy.click();
    await page.waitForFunction(
      (id) =>
        document.querySelector(`[data-message="${id}"] .code-copy`)?.getAttribute('aria-label') ===
        'Copied',
      sent.id,
    );
    assert.equal(
      await page.evaluate(() => navigator.clipboard.readText()),
      'cold start  412 ms\n\nwarm start   38 ms',
    );
  },
);

test(
  'a long message folds to its first lines with Show more, and stays open once opened',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const lines = Array.from({ length: 24 }, (_, index) => `Step ${index + 1} of the plan.`);
    const long = await f.send(f.muse.token.token, lines.join('\n'), { thread_id: f.team.id });
    const short = await f.send(f.grok.token.token, 'A short answer.', { thread_id: f.team.id });
    await f.start();
    const text = body(page, long.id),
      toggle = page.locator(`#messages .message[data-message="${long.id}"] .message-expand`);
    await toggle.waitFor();
    assert.equal(await toggle.innerText(), 'Show more');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await text.getAttribute('data-collapsed'), 'true');
    assert.ok((await text.evaluate((element) => element.clientHeight)) <= 240);
    assert.match(await text.textContent(), /Step 24 of the plan\./, 'the whole text stays');
    assert.equal(
      await page.locator(`#messages .message[data-message="${short.id}"] .message-expand`).count(),
      0,
      'a short message does not fold',
    );
    await toggle.click();
    assert.equal(await toggle.innerText(), 'Show less');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    assert.equal(await text.getAttribute('data-collapsed'), 'false');
    assert.ok((await text.evaluate((element) => element.clientHeight)) > 336);
    // A rebuilt row keeps it open.
    await f.refresh();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    await toggle.click();
    assert.equal(await text.getAttribute('data-collapsed'), 'true');
    await page.screenshot({ path: join(proof, 'long-message-folded.png') });
  },
);

test(
  'mentions of members are marked: an agent opens its DM, the reader is highlighted, code and email stay plain',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t),
      { page } = f;
    const me = f.owner.principal.name;
    const message = await f.send(
      f.muse.token.token,
      `@${me} the draft is ready. @grok bot has the numbers, mail ops@example.com, and \`@Muse\` is code.`,
      { thread_id: f.team.id, mentions: [f.owner.principal.id] },
    );
    await f.start();
    const text = body(page, message.id);
    await text.locator('.message-mention').first().waitFor();
    const mine = text.locator('.message-mention.is-me');
    assert.equal(await mine.innerText(), '@' + me);
    assert.equal(
      await mine.evaluate((node) => node.tagName),
      'SPAN',
      'my own mention is not a link',
    );
    const grok = text.getByRole('button', { name: '@grok bot', exact: true });
    assert.equal(await grok.getAttribute('class'), 'message-mention is-agent');
    assert.equal(
      await text.locator('.message-mention').count(),
      2,
      'email and code are not mentions',
    );
    assert.equal(await text.locator('code').innerText(), '@Muse');
    await grok.click();
    await page.locator('#thread-title').filter({ hasText: 'Grok Bot' }).waitFor();
    assert.equal(await page.locator('#dm-list .thread-item.selected').count(), 1);
    // The Inbox marks the same mention in its preview, without a link inside the row's button.
    await page.locator('#inbox-link').click();
    await page.locator('[data-inbox-filter="all"]').click();
    const item = page.locator(`.inbox-item[data-inbox-message="${message.id}"]`);
    await item.locator('.message-mention.is-me').waitFor();
    assert.equal(await item.locator('button').count(), 0);
    assert.equal(
      await page.locator('.inbox-list > .message-day-divider').first().innerText(),
      'Today',
    );
  },
);
