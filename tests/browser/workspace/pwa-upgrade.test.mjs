import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, cp, readFile, rm } from 'node:fs/promises';
import { join, resolve, extname } from 'node:path';
import { tmpdir } from 'node:os';
import { buildFrontend } from '../../../scripts/build/frontend.mjs';
import { launchBrowser } from '../../helpers/browser.mjs';

// A deployed predecessor with the retired offline shell: network-first HTML, cache-first static files.
const previousWorker = `importScripts('/pwa-assets.js');
self.addEventListener('install',event=>event.waitUntil((async()=>{const cache=await caches.open(PWA_CACHE);await cache.addAll(PWA_ASSETS);await self.skipWaiting();})()));
self.addEventListener('activate',event=>event.waitUntil(self.clients.claim()));
self.addEventListener('fetch',event=>{const request=event.request,url=new URL(request.url);if(request.method!=='GET'||url.origin!==self.location.origin||url.pathname.startsWith('/api/')||url.search)return;
if(request.mode==='navigate'){event.respondWith(fetch(request,{cache:'no-store'}));return;}
if(PWA_ASSETS.includes(url.pathname))event.respondWith((async()=>{const cache=await caches.open(PWA_CACHE);return(await cache.match(url.pathname))||fetch(request);})());});`;

test(
  'an installed offline-shell worker loads fresh app bundles, then updates to the push-only worker, which clears its caches without losing drafts',
  { timeout: 60000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'apc-pwa-upgrade-'));
    for (const name of ['public', 'web', 'scripts/shared/message-text.mjs'])
      await cp(resolve(name), join(directory, name), { recursive: true });
    // Undo generated references so the first navigation reproduces the unfixed release.
    for (const page of ['index', 'manage', 'agents', 'mcp-connect']) {
      const path = join(directory, 'public', page + '.html');
      const { writeFile } = await import('node:fs/promises');
      let html = await readFile(path, 'utf8');
      html = html.replace(/<(?:script|link)\b[^>]*data-source="([^"]+)"[^>]*>/g, (tag, source) =>
        tag.replace(/(?:src|href)="[^"]+"/, (match) => match.split('=')[0] + '="' + source + '"'),
      );
      await writeFile(path, html);
    }
    // A supplied archived bundle permits an exact previous-release reproduction;
    // default is the predecessor's first removed-DOM binding, which must never run.
    const legacyApp = process.env.APC_PREVIOUS_APP_BUNDLE
      ? await readFile(process.env.APC_PREVIOUS_APP_BUNDLE, 'utf8')
      : "document.querySelector('#menu-toggle').addEventListener('click', () => {});";
    const legacyIcon =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><title>Previous icon</title><rect width="64" height="64" fill="white"/></svg>';
    const currentIcon = await readFile(join(directory, 'public/app-icon.svg'), 'utf8');
    let upgraded = false,
      currentWorkerAvailable = false;
    const requests = [];
    const baselineAssets = [
      '/app.js',
      '/agents.js',
      '/conversations.js',
      '/design-system.css',
      '/agents.css',
      '/conversations.css',
      '/receiving-status.css',
      '/app-icon.svg',
    ];
    const server = createServer(async (request, response) => {
      const path = new URL(request.url, 'http://fixture').pathname;
      requests.push(path);
      response.setHeader('Cache-Control', 'no-store');
      if (path === '/sw.js' && !currentWorkerAvailable) {
        response.setHeader('Content-Type', 'text/javascript');
        response.end(previousWorker);
        return;
      }
      if (path === '/pwa-assets.js' && !currentWorkerAvailable) {
        response.setHeader('Content-Type', 'text/javascript');
        response.end(
          `const PWA_CACHE='agentpeerchat-shell-previous';const PWA_ASSETS=${JSON.stringify(baselineAssets)};`,
        );
        return;
      }
      if (path === '/install.html') {
        response.setHeader('Content-Type', 'text/html');
        response.end('<script src="/install-fixture.js"></script>');
        return;
      }
      if (path === '/install-fixture.js') {
        response.setHeader('Content-Type', 'text/javascript');
        response.end("navigator.serviceWorker.register('/sw.js',{updateViaCache:'none'});");
        return;
      }
      if (path.startsWith('/api/')) {
        response.setHeader('Content-Type', 'application/json');
        response.statusCode = path === '/api/v1/status' ? 200 : 401;
        response.end(
          JSON.stringify(
            path === '/api/v1/status' ? { initialized: true } : { error: { message: 'Sign in' } },
          ),
        );
        return;
      }
      if (!upgraded && baselineAssets.includes(path)) {
        response.setHeader(
          'Content-Type',
          path.endsWith('.svg')
            ? 'image/svg+xml'
            : path.endsWith('.js')
              ? 'text/javascript'
              : 'text/css',
        );
        response.end(
          path.endsWith('.svg')
            ? legacyIcon
            : path.endsWith('.js')
              ? legacyApp
              : 'body{--previous-release:yes}',
        );
        return;
      }
      try {
        const file = path === '/' ? '/index.html' : path;
        const bytes = await readFile(join(directory, 'public', file));
        response.setHeader(
          'Content-Type',
          {
            '.html': 'text/html',
            '.js': 'text/javascript',
            '.css': 'text/css',
            '.svg': 'image/svg+xml',
            '.png': 'image/png',
          }[extname(file)] || 'application/octet-stream',
        );
        response.end(bytes);
      } catch {
        response.statusCode = 404;
        response.end('Not found');
      }
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    const base = 'http://127.0.0.1:' + server.address().port;
    const browser = await launchBrowser(),
      page = await browser.newPage();
    t.after(async () => {
      await browser.close();
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
      await rm(directory, { recursive: true, force: true });
    });
    await page.context().addCookies([
      {
        name: 'upgrade-session',
        value: 'session-kept',
        url: base,
        httpOnly: true,
        sameSite: 'Strict',
      },
    ]);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(base + '/install.html');
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
    await page.evaluate(() => {
      localStorage.setItem('upgrade-private-draft', 'keep this');
      sessionStorage.setItem('upgrade-tab-draft', 'keep this too');
    });
    upgraded = true;
    await page.goto(base + '/manage.html');
    await page.waitForFunction(() => document.readyState === 'complete');
    assert.ok(
      errors.some((error) => /null|addEventListener/.test(error)),
      'previous cached entry reproduces the removed-DOM boot failure',
    );
    errors.length = 0;
    await buildFrontend(directory);
    requests.length = 0;
    await page.goto(base + '/manage.html');
    await page.locator('#onboarding[data-mode="login"]').waitFor();
    // Signed-out Chat and Settings open the one sign-in page.
    await page.goto(base + '/');
    await page.waitForURL(base + '/manage.html#return=%2F');
    await page.locator('#auth-form').waitFor();
    await page.goto(base + '/agents.html');
    await page.waitForURL(base + '/manage.html#return=%2Fagents.html');
    await page.locator('#auth-form').waitFor();
    assert.deepEqual(errors, []);
    assert.ok(requests.some((path) => /^\/assets\/app\.[a-f0-9]{12}\.js$/.test(path)));
    assert.ok(requests.some((path) => /^\/assets\/conversations\.[a-f0-9]{12}\.js$/.test(path)));
    assert.ok(requests.some((path) => /^\/assets\/design-system\.[a-f0-9]{12}\.css$/.test(path)));
    assert.equal(
      await page.evaluate(() => fetch('/app-icon.svg').then((response) => response.text())),
      legacyIcon,
      'the legacy cache-first worker retains an unversioned icon until the new worker activates',
    );
    await page.evaluate(() => {
      window.openrelayUpgradeDraftMarker = 'in-memory draft stays open';
    });
    currentWorkerAvailable = true;
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      const activated = new Promise((resolve) =>
        navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }),
      );
      await registration.update();
      await activated;
      // controllerchange may fire before the activate event's cache cleanup ends.
      const controller = navigator.serviceWorker.controller;
      await new Promise((resolve) => {
        const ready = () => {
          if (controller.state !== 'activated') return;
          controller.removeEventListener('statechange', ready);
          resolve();
        };
        controller.addEventListener('statechange', ready);
        ready();
      });
    });
    assert.equal(
      await page.evaluate(() => window.openrelayUpgradeDraftMarker),
      'in-memory draft stays open',
      'worker activation does not force the current document to reload',
    );
    assert.deepEqual(
      await page.evaluate(() => caches.keys()),
      [],
      'activation removes the legacy cache and keeps none',
    );
    // Settings sends a signed-out person on to the sign-in page, which discards the bodies of the
    // first page's responses; read the icon as soon as either page receives it.
    let readIcon;
    const iconText = new Promise((resolve) => {
      readIcon = (response) => {
        if (new URL(response.url()).pathname === '/app-icon.svg')
          response.text().then(resolve, () => {});
      };
    });
    page.on('response', readIcon);
    await page.goto(base + '/agents.html');
    await page.locator('#auth-form').waitFor();
    assert.equal(
      await iconText,
      currentIcon,
      'the next ordinary navigation displays the current icon',
    );
    page.off('response', readIcon);
    assert.deepEqual(errors, []);
    assert.deepEqual(
      await page.evaluate(() => [
        localStorage.getItem('upgrade-private-draft'),
        sessionStorage.getItem('upgrade-tab-draft'),
      ]),
      ['keep this', 'keep this too'],
    );
    assert.equal(
      (await page.context().cookies()).find((cookie) => cookie.name === 'upgrade-session')?.value,
      'session-kept',
    );
    assert.equal(
      await page.evaluate(() => navigator.serviceWorker.controller.scriptURL.endsWith('/sw.js')),
      true,
    );
  },
);
