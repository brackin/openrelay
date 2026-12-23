import { test } from 'node:test';
import assert from 'node:assert/strict';
import { componentPage } from '../../helpers/browser.mjs';
import { nativeBrowserFixture } from '../../helpers/native-browser.mjs';

function gifSize(width, height) {
  const image = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  image.writeUInt16LE(width, 6);
  image.writeUInt16LE(height, 8);
  return image;
}
const gif = gifSize(480, 320);
const hosts = [
  'media.giphy.com',
  ...Array.from({ length: 5 }, (_, i) => `media${i}.giphy.com`),
  'media.tenor.com',
  'media1.tenor.com',
];

async function fixture(
  t,
  {
    reducedMotion = 'no-preference',
    viewport = { width: 600, height: 900 },
    hasTouch = false,
  } = {},
) {
  const page = await componentPage(
    t,
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/styles/message-media.css"><main></main>',
    { reducedMotion, viewport, hasTouch },
  );
  await page.evaluate(async () => {
    const { renderMessageMedia } = await import('/messages/message-media.js');
    window.renderMessage = (message, label) =>
      document.querySelector('main').replaceChildren(renderMessageMedia(message, label));
  });
  const requests = [];
  await page.route('https://**/*', async (route) => {
    requests.push(route.request());
    await route.fulfill({ status: 200, contentType: 'image/gif', body: gif });
  });
  const render = (
    message,
    label = typeof message.content === 'string' ? message.content : message.content?.name,
  ) =>
    page.evaluate(({ message, label }) => window.renderMessage(message, label), { message, label });
  return { page, render, requests };
}

test('GIFs use the exact media allowlist; other URLs and text remain safe links or literal text', async (t) => {
  const { page, render, requests } = await fixture(t, { reducedMotion: 'reduce' });
  for (const host of hosts) {
    await render({ type: 'url', content: `https://${host}/sample.GIF?size=small` });
    assert.equal(await page.locator('.message-media').count(), 1, host);
    assert.equal(await page.locator('img').count(), 0);
  }
  for (const url of [
    'http://media.giphy.com/a.gif',
    'https://media.giphy.com:8443/a.gif',
    'https://media.giphy.com.evil.test/a.gif',
    'https://evil.test/a.gif',
    'https://127.0.0.1/a.gif',
    'https://media.giphy.com/a.svg',
    'https://media.giphy.com/a.gif/more',
    'https://giphy.com/gifs/a',
    'http://giphy.com/gifs/cat-pY2twwBzDxUZ5xhEXV',
    'https://giphy.com:8443/gifs/cat-pY2twwBzDxUZ5xhEXV',
    'https://giphy.com.evil.test/gifs/cat-pY2twwBzDxUZ5xhEXV',
    'https://giphy.com/search/cats',
    'https://tenor.com/search/cats-gifs',
    'https://tenor.com/view/not-a-gif',
    'https://tenor.com/view/name-gif-12345678/more',
    'http://tenor.com/view/cat-gif-12345678',
    'https://tenor.com.evil.test/view/cat-gif-12345678',
    'https://tenor.com:8443/view/cat-gif-12345678',
    'https://media1.tenor.com.evil.test/a.gif',
    'https://media1.tenor.com/a.gif/more',
    'https://giphy.com/gifs/cat-pY2twwBzDxUZ5xhEXV/more',
    'https://giphy.com/gifs/cat-invalid_id',
  ]) {
    await render({ type: 'url', content: url });
    assert.equal(await page.locator('.message-media').count(), 0, url);
    assert.equal(await page.locator('a').getAttribute('href'), url);
  }
  for (const url of [
    'javascript:alert(1)',
    'data:image/gif;base64,abc',
    'https://user:pass@media.giphy.com/a.gif',
  ]) {
    await render({ type: 'url', content: url });
    assert.equal(await page.locator('a,img').count(), 0, url);
    assert.equal(await page.locator('.message-text').textContent(), url);
  }
  const text = '<img src=x onerror=alert(1)> 😂👩🏽‍💻🎉';
  await render({ type: 'text', content: text });
  assert.equal(await page.locator('main').textContent(), text);
  assert.equal(await page.locator('img').count(), 0);
  assert.equal(requests.length, 0);
});

test('source labels use the parsed host and safe path words only, without fetching the destination', async (t) => {
  const { page, render, requests } = await fixture(t);
  const base = 'https://books.example.org:8443/';
  for (const segment of [
    '%E0%A4%A',
    '%3Cb%3Epromo%3C%2Fb%3E',
    'offer%2Fitem',
    'another.example',
    '%E2%80%AEtxt',
    'a'.repeat(300),
    'addfa863-315f-4772-92cd-5421a891f000',
    '',
  ]) {
    const url = base + segment + '?name=example-content#headline';
    await render({ type: 'url', content: url });
    assert.equal(await page.locator('.message-source').getAttribute('href'), url);
    assert.equal(await page.locator('.source-host').textContent(), 'books.example.org:8443');
    assert.equal(await page.locator('.source-label,b,img,script:not([src])').count(), 0);
  }
  const url = base + 'caf%C3%A9-hours.html?until=tomorrow';
  await render({ type: 'artifact', content: { url } }, url);
  assert.equal(await page.locator('.source-label').textContent(), 'Café hours');
  await render({ type: 'artifact', content: { url, name: 'Visit the shop' } });
  assert.equal(await page.locator('a').innerText(), 'Visit the shop');
  assert.equal(await page.locator('a').getAttribute('href'), url);
  const http = url.replace('https:', 'http:');
  await render({ type: 'text', content: http });
  assert.equal(await page.locator('a').innerText(), http);
  await render({
    type: 'text',
    content: 'https://user:secret@books.example.org/path/to/a-long-post-about-something',
  });
  assert.equal(await page.locator('a').count(), 0);
  assert.deepEqual(requests, []);
});

test('GIPHY share links and direct media URLs preview the same GIF while preserving the original destination', async (t) => {
  const { page, render, requests } = await fixture(t);
  const id = 'pY2twwBzDxUZ5xhEXV',
    direct = `https://media.giphy.com/media/${id}/giphy.gif`;
  for (const source of [
    direct,
    `https://giphy.com/gifs/Felini-hello-cat-hi-${id}`,
    `https://www.giphy.com/gifs/${id}/?utm_source=share#preview`,
  ]) {
    await render({ type: 'url', content: source });
    await page.waitForFunction(() => document.querySelector('img')?.naturalWidth === 480);
    assert.equal(await page.locator('.message-media').count(), 1);
    assert.equal(await page.locator('img').getAttribute('src'), direct);
    assert.equal(await page.locator('.message-media-frame a').getAttribute('href'), source);
    assert.equal(await page.locator('.message-media-source').textContent(), 'GIPHY');
  }
  assert.ok(requests.length > 0);
  assert.ok(
    requests.every((request) => request.url() === direct && !request.headers().referer),
    'share pages are never fetched or embedded',
  );
});

test('Tenor share previews use only the numeric ID and preserve the source link and reduced motion', async (t) => {
  const { page, render, requests } = await fixture(t, { reducedMotion: 'reduce' });
  const source = 'https://tenor.com/view/lets-get-to-work-gif-14822246?share=abc#clip';
  const preview = 'https://tenor.com/view/14822246.gif';
  await render({
    type: 'text',
    content: 'A caption.\n' + source + '\nhttps://www.tenor.com/view/14822246/\n',
  });
  assert.equal(await page.locator('.message-media').count(), 1);
  assert.equal(await page.locator('.message-media-source').innerText(), 'Tenor');
  assert.equal(await page.locator('.message-media-frame a').getAttribute('href'), source);
  assert.equal(await page.locator('.message-text').innerText(), 'A caption.');
  assert.equal(requests.length, 0);
  await page.getByRole('button', { name: 'Play GIF' }).click();
  await page.waitForFunction(() => document.querySelector('img')?.naturalWidth === 480);
  assert.deepEqual(
    requests.map((r) => r.url()),
    [preview],
  );
  assert.equal(requests[0].headers().referer, undefined);
  await page.getByRole('button', { name: 'Pause GIF' }).click();
  assert.equal(await page.locator('img').count(), 0);
  await render({ type: 'text', content: '`' + source + '`' });
  assert.equal(await page.locator('.message-media').count(), 0);
});

test('multiple GIPHY share links expand once each and preserve prose, Markdown labels and literal code', async (t) => {
  const { page, render } = await fixture(t);
  const ids = ['pY2twwBzDxUZ5xhEXV', 'hhX1CPgf8enf6yOy3m', 'FGC2P73zf4UZSOGAoW'];
  const sources = ids.map((id) => `https://giphy.com/gifs/hello-cat-${id}`);
  const direct = ids.map((id) => `https://media.giphy.com/media/${id}/giphy.gif`);
  await render({
    type: 'text',
    content: 'As requested 🐱\n\n' + sources.join('\n') + '\n' + direct[0],
  });
  await page.waitForFunction(
    () =>
      document.querySelectorAll('img').length === 3 &&
      [...document.querySelectorAll('img')].every((image) => image.naturalWidth === 480),
  );
  assert.deepEqual(
    await page.locator('img').evaluateAll((images) => images.map((image) => image.src)),
    direct,
  );
  assert.equal(await page.locator('.message-text').textContent(), 'As requested 🐱');
  assert.equal(
    await page.locator('.message-media').count(),
    3,
    'matching share and media links do not create duplicate cards',
  );
  assert.deepEqual(
    await page
      .locator('.message-media-frame a')
      .evaluateAll((links) => links.map((link) => link.href)),
    sources,
    'a later direct URL does not replace the original share destination',
  );
  await render({
    type: 'text',
    content: `${direct[0]}\n${sources[0]}\nhttps://www.giphy.com/gifs/${ids[0]}\n\nFirst paragraph.\n\nSecond paragraph.\n\n${sources[1]}\n${direct[1]}`,
  });
  assert.equal(
    await page.locator('.message-text').textContent(),
    'First paragraph.\n\nSecond paragraph.',
    'only the outer gaps left by expanded URLs are trimmed',
  );
  assert.deepEqual(
    await page
      .locator('.message-media-frame a')
      .evaluateAll((links) => links.map((link) => link.href)),
    sources.slice(0, 2),
    'prefer a share destination over earlier direct media and retain the first share across duplicates',
  );
  await render({
    type: 'text',
    content: `Try [the cat](${sources[0]}), then keep talking.\n\`${sources[1]}\``,
  });
  assert.equal(await page.locator('.message-text a').getAttribute('href'), sources[0]);
  assert.equal(await page.locator('.message-text a').textContent(), 'the cat');
  assert.equal(await page.locator('.message-inline-code').textContent(), sources[1]);
  assert.equal(await page.locator('.message-media').count(), 1);
});

test('a missing Tenor preview keeps the original clickable share URL', async (t) => {
  const { page, render } = await fixture(t);
  const source = 'https://tenor.com/view/hello-gif-987654321';
  let attempts = 0;
  await page.route('https://tenor.com/view/987654321.gif', (route) => {
    attempts++;
    return route.fulfill({ status: 404 });
  });
  await render({ type: 'url', content: source });
  await page.locator('main > a').waitFor({ timeout: 3000 });
  assert.equal(attempts, 1);
  assert.equal(await page.locator('a').getAttribute('href'), source);
  assert.equal(await page.locator('img,button').count(), 0);
});

test('unavailable GIPHY share previews fall back to normal original links without retrying on rerender', async (t) => {
  const { page, render } = await fixture(t, { reducedMotion: 'reduce' });
  const source = 'https://giphy.com/gifs/deleted-cat-pY2twwBzDxUZ5xhEXV';
  let requests = 0;
  await page.route('https://media.giphy.com/media/pY2twwBzDxUZ5xhEXV/giphy.gif', async (route) => {
    requests++;
    await route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not found' });
  });
  const message = {
    id: 'missing-share',
    type: 'text',
    content:
      'Still worth a look: ' +
      source +
      '\nhttps://media.giphy.com/media/pY2twwBzDxUZ5xhEXV/giphy.gif',
  };
  await render(message);
  assert.equal(requests, 0, 'reduced motion still requires an explicit play');
  await page.getByRole('button', { name: 'Play GIF' }).click();
  await page.waitForFunction(() => !document.querySelector('.message-media'));
  assert.equal(
    await page.locator('img,button').count(),
    0,
    'failed share previews leave no broken card or control',
  );
  assert.equal(await page.locator('a').getAttribute('href'), source);
  assert.equal(await page.locator('a').textContent(), source);
  assert.equal(await page.locator('a').getAttribute('rel'), 'noopener noreferrer');
  assert.equal(await page.locator('.message-text').textContent(), 'Still worth a look:');
  await render(message);
  assert.equal(await page.locator('.message-media,img').count(), 0);
  assert.equal(await page.locator('a').getAttribute('href'), source);
  assert.equal(requests, 1, 'normal reconciliation does not repeatedly request a failed preview');
  await render({ type: 'artifact', content: { url: source, name: 'A cat worth sharing' } });
  assert.equal(await page.locator('a').getAttribute('href'), source);
  assert.equal(
    await page.locator('a').textContent(),
    'A cat worth sharing',
    'artifact fallback keeps its caption',
  );
  await render({ type: 'text', content: 'Try https://giphy.com/search/cats instead.' });
  assert.equal(await page.locator('.message-media,img').count(), 0);
  assert.equal(await page.locator('a').getAttribute('href'), 'https://giphy.com/search/cats');
});

test('GIF preview preserves layout, suppresses referrers and offers pause and replay on small screens', async (t) => {
  const { page, render, requests } = await fixture(t, { viewport: { width: 280, height: 600 } });
  const { promise: held, resolve: release } = Promise.withResolvers();
  await page.route('https://media.giphy.com/held.gif', async (route) => {
    requests.push(route.request());
    await held;
    await route.fulfill({ status: 200, contentType: 'image/gif', body: gif });
  });
  const caption = 'That meeting could have been an emoji 😂 <script>bad()</script>';
  const message = {
    id: 'gif-layout-fixture',
    type: 'artifact',
    content: { url: 'https://media.giphy.com/held.gif', name: caption },
  };
  await render(message);
  const before = await page.locator('.message-media-preview').boundingBox();
  assert.ok(before.width <= 264 && before.height > 100);
  assert.equal(
    await page.locator('img').isVisible(),
    false,
    'first-load placeholder cannot display a GIF at the wrong proportions',
  );
  assert.equal(await page.locator('.message-media-caption').textContent(), caption);
  assert.equal(await page.locator('script:not([src])').count(), 0);
  release();
  await page.waitForFunction(() => document.querySelector('img')?.naturalWidth === 480);
  const loaded = await page.locator('.message-media-preview').boundingBox();
  assert.ok(loaded.width <= 264 && loaded.height <= 240);
  assert.ok(Math.abs(loaded.width / loaded.height - 1.5) < 0.01);
  assert.equal(await page.locator('.message-media-status').isHidden(), true);
  assert.equal(await page.locator('img').isVisible(), true);
  assert.equal(requests[0].headers().referer, undefined);
  assert.equal(await page.locator('.message-link').getAttribute('rel'), 'noopener noreferrer');
  assert.equal(await page.locator('img').getAttribute('alt'), caption);
  await page.locator('.message-media').hover();
  await page.getByRole('button', { name: 'Pause GIF' }).click();
  assert.equal(await page.locator('img').count(), 0);
  assert.deepEqual(await page.locator('.message-media-preview').boundingBox(), loaded);
  await render(message);
  assert.equal(await page.locator('img').count(), 0, 'feed rerender preserves a deliberate pause');
  assert.deepEqual(
    await page.locator('.message-media-preview').boundingBox(),
    loaded,
    'cached dimensions avoid replaying first-load layout changes',
  );
  await page.getByRole('button', { name: 'Play GIF' }).click();
  await page.waitForFunction(() => document.querySelector('img')?.naturalWidth === 480);
  assert.equal(await page.locator('.message-media-toggle').getAttribute('aria-pressed'), 'true');
});

test('reduced motion waits for consent and a failed preview keeps its link and can be retried', async (t) => {
  const { page, render, requests } = await fixture(t, { reducedMotion: 'reduce' });
  await render({ type: 'url', content: 'https://media.tenor.com/ready.gif' });
  assert.equal(await page.locator('img').count(), 0);
  assert.equal(requests.length, 0);
  await page.getByRole('button', { name: 'Play GIF' }).click();
  await page.waitForFunction(() => document.querySelector('img')?.naturalWidth === 480);
  assert.equal(requests.length, 1);
  await page.route('https://media.tenor.com/missing.gif', (route) =>
    route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not found' }),
  );
  await render({
    type: 'artifact',
    content: { url: 'https://media.tenor.com/missing.gif', name: 'A tiny celebration 🎉' },
  });
  const before = await page.locator('.message-media-preview').boundingBox();
  await page.getByRole('button', { name: 'Play GIF' }).click();
  await page.waitForFunction(
    () => document.querySelector('.message-media-status')?.textContent === 'Preview unavailable',
  );
  assert.equal(await page.locator('img').count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Retry GIF' }).isVisible(), true);
  assert.equal(
    await page.locator('.message-link').getAttribute('href'),
    'https://media.tenor.com/missing.gif',
  );
  assert.equal(await page.locator('.message-media-caption').textContent(), 'A tiny celebration 🎉');
  assert.deepEqual(await page.locator('.message-media-preview').boundingBox(), before);
  await page.route('https://media.tenor.com/missing.gif', (route) =>
    route.fulfill({ status: 200, contentType: 'image/gif', body: gif }),
  );
  await page.getByRole('button', { name: 'Retry GIF' }).click();
  await page.waitForFunction(() => document.querySelector('img')?.naturalWidth === 480);
  const recovered = await page.locator('.message-media-preview').boundingBox();
  assert.ok(recovered.width <= 320 && recovered.height <= 240);
});

test('GIF frames follow intrinsic proportions and keep overlay controls accessible without a footer button', async (t) => {
  const { page, render } = await fixture(t);
  for (const [width, height] of [
    [240, 600],
    [720, 240],
    [400, 400],
  ]) {
    const url = `https://media.giphy.com/shape-${width}-${height}.gif`;
    await page.route(url, (route) =>
      route.fulfill({ status: 200, contentType: 'image/gif', body: gifSize(width, height) }),
    );
    await render({ id: `shape-${width}`, type: 'url', content: url });
    await page.waitForFunction(
      (expected) => document.querySelector('img')?.naturalWidth === expected,
      width,
    );
    const frame = await page.locator('.message-media-preview').boundingBox();
    assert.ok(frame.width <= 320 && frame.height <= 240);
    assert.ok(
      Math.abs(frame.width / frame.height - width / height) < 0.01,
      'frame matches the image, without grey sidebars or cropping',
    );
    assert.equal(await page.locator('.message-media-footer button').count(), 0);
    assert.ok((await page.locator('.message-media-footer').boundingBox()).height < 20);
  }
  const toggle = page.getByRole('button', { name: 'Pause GIF' });
  assert.equal(await toggle.evaluate((button) => getComputedStyle(button).opacity), '0');
  await page.locator('.message-media-frame a').focus();
  await page.keyboard.press('Tab');
  await page.waitForFunction(
    () => getComputedStyle(document.querySelector('.message-media-toggle')).opacity === '1',
  );
  assert.equal(await toggle.evaluate((button) => button === document.activeElement), true);
  await page.keyboard.press('Space');
  assert.equal(await page.locator('img').count(), 0);
  assert.equal(
    await page.getByRole('button', { name: 'Play GIF' }).getAttribute('aria-pressed'),
    'false',
  );

  const touch = await fixture(t, { viewport: { width: 390, height: 844 }, hasTouch: true });
  await touch.render({ type: 'url', content: 'https://media.giphy.com/touch.gif' });
  await touch.page.waitForFunction(() => document.querySelector('img')?.naturalWidth === 480);
  const touchControl = touch.page.getByRole('button', { name: 'Pause GIF' });
  assert.equal(await touchControl.evaluate((button) => getComputedStyle(button).opacity), '1');
  const target = await touchControl.boundingBox();
  assert.ok(target.width >= 44 && target.height >= 44);
  for (const [width, height] of [
    [720, 40],
    [60, 600],
  ]) {
    const url = `https://media.giphy.com/thin-${width}.gif`;
    await touch.page.route(url, (route) =>
      route.fulfill({ status: 200, contentType: 'image/gif', body: gifSize(width, height) }),
    );
    await touch.render({ type: 'url', content: url });
    await touch.page.waitForFunction(
      (expected) => document.querySelector('img')?.naturalWidth === expected,
      width,
    );
    const control = touch.page.getByRole('button', { name: 'Pause GIF' });
    const box = await control.boundingBox();
    assert.ok(box.width >= 44 && box.height >= 44);
    await control.click();
    assert.equal(
      await touch.page.locator('img').count(),
      0,
      'extreme proportions cannot clip the control',
    );
  }
});

test('learning image proportions keeps the visible transcript anchored', async (t) => {
  const { page, render } = await fixture(t);
  const { promise: held, resolve: release } = Promise.withResolvers();
  const { promise: requested, resolve: entered } = Promise.withResolvers();
  await page.route('https://media.giphy.com/late-portrait.gif', async (route) => {
    entered();
    await held;
    await route.fulfill({ status: 200, contentType: 'image/gif', body: gifSize(240, 600) });
  });
  await render({ type: 'url', content: 'https://media.giphy.com/late-portrait.gif' });
  await requested;
  await page.evaluate(() => {
    const pane = document.querySelector('main'),
      media = pane.firstElementChild;
    pane.className = 'message-scroll';
    pane.style.cssText = 'height:260px;overflow-y:auto';
    const first = document.createElement('article');
    first.className = 'message';
    first.dataset.message = 'gif';
    first.append(media);
    pane.append(first);
    for (let index = 0; index < 20; index++) {
      const row = document.createElement('article');
      row.className = 'message';
      row.dataset.message = String(index);
      row.textContent = 'Message ' + index;
      row.style.height = '60px';
      pane.append(row);
    }
    pane.scrollTop = 380;
  });
  const before = await page.locator('[data-message="4"]').boundingBox();
  release();
  await page.waitForFunction(() => document.querySelector('img')?.naturalHeight === 600);
  const after = await page.locator('[data-message="4"]').boundingBox();
  assert.ok(
    Math.abs(before.y - after.y) <= 1,
    'new image dimensions must not move the passage being read',
  );
});

test('text GIF cards preserve prose, limit media requests and retain independent playback choices', async (t) => {
  const { page, render, requests } = await fixture(t);
  const message = {
    id: 'text-gifs',
    type: 'text',
    content:
      'Aloha 🌺 https://media.giphy.com/one.gif — peak cat energy\nThen https://media.tenor.com/two.gif! <script>literal</script>',
  };
  await render(message);
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('img')].length === 2 &&
      [...document.querySelectorAll('img')].every((image) => image.naturalWidth === 480),
  );
  assert.equal(
    await page.locator('.message-text').textContent(),
    'Aloha 🌺 — peak cat energy\nThen! <script>literal</script>',
  );
  assert.equal(await page.locator('.message-media').count(), 2);
  assert.equal(
    await page
      .locator('.message-media-source')
      .allTextContents()
      .then((values) => values.join(',')),
    'GIPHY,Tenor',
  );
  await page.locator('.message-media').first().hover();
  await page.getByRole('button', { name: 'Pause GIF' }).first().click();
  await render(message);
  assert.equal(await page.locator('.message-media').first().locator('img').count(), 0);
  assert.equal(await page.locator('.message-media').last().locator('img').count(), 1);
  await render({
    type: 'text',
    content: 'Try [my GIF](https://media.giphy.com/one.gif), then keep talking.',
  });
  assert.equal(await page.locator('.message-text').textContent(), 'Try my GIF, then keep talking.');
  assert.equal(
    await page.locator('.message-text a').getAttribute('href'),
    'https://media.giphy.com/one.gif',
  );
  const url = 'https://media.giphy.com/one.gif';
  for (const [content, expected] of [
    ['My gif entry: ' + url + ' — peak cat, no notes', 'My gif entry: peak cat, no notes'],
    ['A ' + url + ' B', 'A B'],
    ['A ' + url + ' https://media.tenor.com/two.gif B', 'A B'],
    ['[Look](' + url + ') https://media.tenor.com/two.gif here', 'Look here'],
    ['before(' + url + ')after', 'before after'],
    ['Try [the cat](' + url + ')!', 'Try the cat!'],
    ['First: ' + url + '\nSecond: https://media.tenor.com/two.gif', 'First:\nSecond:'],
  ]) {
    await render({ type: 'text', content });
    assert.equal(await page.locator('.message-text').textContent(), expected);
    assert.equal(await page.locator('.message-text a').filter({ hasText: /^GIF$/ }).count(), 0);
  }
  await render({ type: 'text', content: url + '\n' + url });
  assert.equal(await page.locator('.message-media').count(), 1);
  assert.equal(await page.locator('.message-text').count(), 0);
  await render({ type: 'text', content: '`' + url + '`' });
  assert.equal(await page.locator('.message-media').count(), 0);
  assert.equal(await page.locator('.message-text code').textContent(), url);
  const many = Array.from({ length: 6 }, (_, index) => `https://media.tenor.com/${index}.gif`).join(
    '\n',
  );
  await render({ type: 'text', content: many });
  assert.equal(await page.locator('.message-media').count(), 4);
  assert.match(
    await page.locator('.message-text').textContent(),
    /4\.gif\nhttps:\/\/media\.tenor\.com\/5\.gif/,
  );
  await render({
    type: 'text',
    content:
      'https://evil.test/a.gif https://media.giphy.com.evil.test/a.gif https://user:pass@media.giphy.com/a.gif',
  });
  assert.equal(await page.locator('img').count(), 0);
  assert.equal(
    await page.locator('a').count(),
    2,
    'ordinary safe URLs become links without fetching previews',
  );
  assert.equal(await page.locator('a[href*="user:pass"]').count(), 0);
  assert.ok(requests.every((request) => hosts.includes(new URL(request.url()).hostname)));
});

test('only a shallow supported JSON artifact becomes a card and unsafe JSON remains literal', async (t) => {
  const { page, render } = await fixture(t, { reducedMotion: 'reduce' });
  const envelope = {
    type: 'artifact',
    content: {
      url: 'https://media0.giphy.com/media/M3OmXkez5JN96/giphy.gif',
      name: 'my entry: peak cat energy',
    },
    reply_to: 'not-a-real-route',
    idempotency_key: 'not-a-real-key',
  };
  await render({ type: 'json', content: envelope }, JSON.stringify(envelope));
  assert.equal(await page.locator('.message-media').count(), 1);
  assert.equal(await page.locator('.message-media-caption').textContent(), envelope.content.name);
  assert.equal(await page.locator('img').count(), 0);
  for (const content of [
    { ...envelope, content: { url: 'javascript:alert(1)', name: 'not media' } },
    { ...envelope, content: { url: 'https://evil.test/a.gif', name: 'not media' } },
    { ...envelope, content: { ...envelope.content, important_data: 'do not hide this' } },
    { ...envelope, important_note: 'do not hide this either' },
    { content: envelope },
  ]) {
    const label = JSON.stringify(content);
    await render({ type: 'json', content }, label);
    assert.equal(await page.locator('.message-code').textContent(), label);
    assert.equal(await page.locator('a,img').count(), 0);
  }
});

test(
  'Random renders agent GIFs and emoji through the real app with narrow CSP and human unread clearing',
  { timeout: 45000 },
  async (t) => {
    const { page, api, owner, muse, start, base } = await nativeBrowserFixture(t);
    await page.setViewportSize({ width: 390, height: 844 });
    const channel = (await api('/channels', owner.access_key)).items.find(
      (item) => item.id === 'thr_random',
    );
    assert.ok(channel);
    const imageMessage = (
      await api('/messages', muse.token.token, {
        thread_id: channel.id,
        type: 'artifact',
        content: {
          url: 'https://media.tenor.com/random-fixture.gif',
          name: 'The inbox after one quiet afternoon 😂',
        },
      })
    ).message;
    const text = 'Random energy: 😂 👩🏽‍💻 🎉 <img src=x onerror=alert(1)>';
    await api('/messages', muse.token.token, {
      thread_id: channel.id,
      type: 'text',
      content: text,
    });
    let imageRequests = 0;
    await page.route('https://media.tenor.com/**', async (route) => {
      imageRequests++;
      assert.equal(route.request().headers().referer, undefined);
      await route.fulfill({ status: 200, contentType: 'image/gif', body: gif });
    });
    await start('thread=' + channel.id);
    await page.waitForFunction(
      () => document.querySelector('#thread-title')?.textContent === 'Random',
    );
    assert.equal(await page.locator('#thread-title').textContent(), 'Random');
    await page.waitForFunction(
      () => document.querySelector('#messages .message-media img')?.naturalWidth === 480,
    );
    assert.ok(imageRequests > 0);
    const contentImages = page.locator('#messages .message-body img');
    assert.equal(
      await contentImages.count(),
      1,
      'only the explicit media message can create an image in message content',
    );
    assert.equal(
      await contentImages.getAttribute('src'),
      'https://media.tenor.com/random-fixture.gif',
    );
    assert.equal(await page.locator('#messages .message-text').last().textContent(), text);
    assert.equal(
      await page
        .locator(`#messages .message[data-message="${imageMessage.id}"] .message-media-caption`)
        .textContent(),
      'The inbox after one quiet afternoon 😂',
    );
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const policy = (await page.request.get(base + '/')).headers()['content-security-policy'];
    assert.match(policy, /img-src [^;]*https:\/\/media\.tenor\.com/);
    assert.doesNotMatch(policy, /img-src [^;]*(?:\*|https:(?:;|\s))/);
    await page.locator('#main-message').click();
    await page.waitForFunction(
      async () => {
        const response = await fetch('/api/v1/browser/unread');
        const summary = await response.json();
        return !summary.conversations.some(
          (item) => item.thread_id === 'thr_random' && item.unread_count,
        );
      },
      null,
      { timeout: 10000 },
    );
  },
);

test(
  'Random replies preview Tenor shares and media1 captions through the app policy',
  { timeout: 30000 },
  async (t) => {
    const { page, api, owner, grok, muse, send, start } = await nativeBrowserFixture(t);
    await api('/channels', owner.access_key);
    const thread_id = 'thr_random';
    const root = await send(owner.access_key, 'Share a GIF', { thread_id });
    const source = 'https://tenor.com/view/example-gif-14822246';
    const preview = 'https://tenor.com/view/14822246.gif';
    const direct = 'https://media1.tenor.com/m/ExampleAAAAd/second.gif';
    const destination = { thread_id, reply_to: root.id };
    await send(muse.token.token, source + '\n', destination);
    await send(grok.token.token, 'Caption.\n' + direct, destination);
    const requests = [];
    await page.route('https://**/*', async (route) => {
      const request = route.request();
      requests.push(request);
      // Fulfill both image requests locally. A synthetic redirect would leave
      // Playwright interception and hit the real provider during the suite.
      if ([preview, direct].includes(request.url()))
        return route.fulfill({ status: 200, contentType: 'image/gif', body: gif });
      return route.abort();
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await start('thread=' + thread_id + '&topic=' + root.id);
    const frames = page.locator('#topic-messages .message-media');
    await frames.nth(1).waitFor();
    assert.equal(await frames.count(), 2);
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll('#topic-messages .message-media img')].filter(
          (img) => img.naturalWidth === 480,
        ).length === 2,
      null,
      { timeout: 5000 },
    );
    assert.deepEqual(await frames.locator('.message-media-source').allTextContents(), [
      'Tenor',
      'Tenor',
    ]);
    assert.deepEqual(
      await frames
        .locator('.message-media-frame a')
        .evaluateAll((links) => links.map((a) => a.href)),
      [source, direct],
    );
    assert.deepEqual(new Set(requests.map((r) => r.url())), new Set([preview, direct]));
    assert.ok(requests.every((r) => !r.headers().referer));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  },
);

test(
  'Random shows existing text and legacy JSON GIFs as cards in channel and side thread without changing routing',
  { timeout: 45000 },
  async (t) => {
    const { page, api, owner, muse, grok, codex, start } = await nativeBrowserFixture(t);
    await api('/channels', owner.access_key);
    const root = (
      await api('/messages', owner.access_key, {
        thread_id: 'thr_random',
        type: 'text',
        content: 'Send the best GIF',
      })
    ).message;
    const urls = [
      'https://giphy.com/gifs/hello-cat-gkqmZFPiAZWlHZC320',
      'https://media0.giphy.com/media/M3OmXkez5JN96/giphy.gif',
      'https://media.giphy.com/media/JIX9t2j0ZTN9S/giphy.gif',
    ];
    const previews = [
      'https://media.giphy.com/media/gkqmZFPiAZWlHZC320/giphy.gif',
      ...urls.slice(1),
    ];
    const textReply = (
      await api('/messages', grok.token.token, {
        thread_id: 'thr_random',
        type: 'text',
        reply_to: root.id,
        content: 'Aloha from the Kona desk 🌺 ' + urls[0],
      })
    ).message;
    const museReply = (
      await api('/messages', muse.token.token, {
        thread_id: 'thr_random',
        type: 'text',
        reply_to: root.id,
        content: 'my gif entry: ' + urls[1] + ' — peak cat energy, no notes',
      })
    ).message;
    const urlReply = (
      await api('/messages', codex.token.token, {
        thread_id: 'thr_random',
        type: 'url',
        reply_to: root.id,
        content: urls[2],
      })
    ).message;
    const legacy = (
      await api('/messages', muse.token.token, {
        thread_id: 'thr_random',
        type: 'json',
        content: {
          type: 'artifact',
          content: { url: urls[1], name: 'my entry: peak cat energy' },
          reply_to: root.id,
          idempotency_key: 'ignored-embedded-key',
        },
      })
    ).message;
    const shapes = [
      [240, 600],
      [400, 400],
      [640, 360],
    ];
    await page.route('https://*.giphy.com/**', (route) => {
      const [width, height] = shapes[previews.indexOf(route.request().url())];
      return route.fulfill({ status: 200, contentType: 'image/gif', body: gifSize(width, height) });
    });
    await start('thread=thr_random');
    const legacyCard = page.locator(`#messages [data-message="${legacy.id}"] .message-media`);
    await legacyCard.waitFor();
    assert.equal(
      await legacyCard.locator('.message-media-caption').textContent(),
      'my entry: peak cat energy',
    );
    await page.evaluate((id) => {
      location.hash = 'thread=thr_random&topic=' + id;
    }, root.id);
    for (const message of [textReply, museReply, urlReply])
      await page.locator(`#topic-messages [data-message="${message.id}"] .message-media`).waitFor();
    await page.waitForFunction(() =>
      [...document.querySelectorAll('#topic-messages .message-media img')].every(
        (image) => image.naturalWidth > 0,
      ),
    );
    assert.equal(await page.locator('#topic-messages .message-media').count(), 3);
    assert.equal(
      await page
        .locator(`#topic-messages [data-message="${textReply.id}"] .message-media-frame a`)
        .getAttribute('href'),
      urls[0],
      'Random keeps the original share link alongside the inline preview',
    );
    assert.equal(
      await page.locator(`#topic-messages [data-message="${legacy.id}"]`).count(),
      0,
      'embedded JSON routing cannot move the original top-level message',
    );
    assert.equal(
      await page
        .locator(`#topic-messages [data-message="${museReply.id}"] .message-text`)
        .textContent(),
      'my gif entry: peak cat energy, no notes',
    );
    for (const viewport of [
      { width: 1440, height: 960 },
      { width: 1024, height: 768 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(viewport);
      assert.ok(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        'no page overflow at ' + viewport.width,
      );
      assert.ok(
        await page
          .locator('#topic-panel')
          .evaluate((panel) =>
            [...panel.querySelectorAll('.message-media')].every(
              (card) => card.getBoundingClientRect().right <= panel.getBoundingClientRect().right,
            ),
          ),
        'cards fit the thread at ' + viewport.width,
      );
      assert.ok(
        await page.locator('#topic-panel').evaluate((panel) =>
          [...panel.querySelectorAll('.message-media-preview')].every((frame) => {
            const image = frame.querySelector('img'),
              box = frame.getBoundingClientRect();
            return (
              box.width <= 320 &&
              box.height <= 240 &&
              Math.abs(box.width / box.height - image.naturalWidth / image.naturalHeight) < 0.01
            );
          }),
        ),
        'natural image proportions stay compact at ' + viewport.width,
      );
    }
    const stored = (await api('/messages/' + legacy.id, owner.access_key)).message;
    assert.equal(stored.reply_to, undefined);
    assert.equal(stored.content.reply_to, root.id);
  },
);

test(
  'a card from the removed Wiki shows one plain line, without its page ID or a link, in the message and as its thread context',
  { timeout: 30000 },
  async (t) => {
    const { page, api, owner, muse, start } = await nativeBrowserFixture(t);
    const team = (await api('/team', owner.access_key)).thread;
    const card = (
      await api('/messages', muse.token.token, {
        thread_id: team.id,
        type: 'json',
        content: { kind: 'page', page_id: 'pag_retired_fixture' },
      })
    ).message;
    const line = 'Shared a Wiki page (the Wiki has been removed)';
    await start('thread=' + team.id);
    const message = page.locator(`#messages .message[data-message="${card.id}"]`);
    await message.waitFor();
    assert.equal(await message.locator('.message-text').textContent(), line);
    assert.equal(await message.locator('pre, a').count(), 0, 'no raw JSON and no dead link');
    assert.doesNotMatch(await message.innerText(), /pag_retired_fixture|"kind"/);
    await page.evaluate(
      ([thread, topic]) => {
        location.hash = 'thread=' + thread + '&topic=' + topic;
      },
      [card.thread_id, card.id],
    );
    await page.waitForFunction(
      (text) => document.querySelector('#topic-context-text')?.textContent === text,
      line,
    );
  },
);
