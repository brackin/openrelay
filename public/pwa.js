// @ts-check
// App experience: install prompt, standalone state, offline banner and viewport height.
// Each page bundle registers the push service worker.
import { viewportBox } from './dom.js';

export function wireAppViewport() {
  const viewport = () => {
    // Follow the keyboard, but let the browser pan and magnify an existing layout on zoom.
    if ((window.visualViewport?.scale ?? 1) > 1.01) return;
    const { top, height } = viewportBox();
    document.documentElement.style.setProperty('--app-height', `${height}px`);
    document.documentElement.style.setProperty('--viewport-top', `${Math.max(0, top)}px`);
  };
  window.addEventListener('pageshow', viewport);
  window.addEventListener('resize', viewport);
  window.visualViewport?.addEventListener('resize', viewport);
  window.visualViewport?.addEventListener('scroll', viewport);
  viewport();
}

export function createAppExperience({
  installButton,
  settingsButton,
  banner,
  showHelp,
  onPush,
  onResume,
}) {
  let deferred;
  const standalone = () =>
    matchMedia('(display-mode: standalone)').matches ||
    Reflect.get(navigator, 'standalone') === true;
  wireAppViewport();
  const connectivity = () => {
    banner.hidden = navigator.onLine !== false;
    banner.textContent = 'You’re offline. Your draft is saved; reconnect to send.';
    document.body.classList.toggle('app-offline', navigator.onLine === false);
  };
  const labels = () => {
    installButton.title = installButton.ariaLabel = 'Install app';
    settingsButton.textContent = standalone() ? 'App installed' : 'Install app';
    connectivity();
  };
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = e;
    installButton.hidden = standalone();
  });
  window.addEventListener('appinstalled', () => {
    deferred = null;
    installButton.hidden = true;
    labels();
  });
  const install = async () => {
    if (standalone()) {
      showHelp('App installed', 'You’re already using the app.');
      return;
    }
    if (deferred) {
      const event = deferred;
      deferred = null;
      await event.prompt();
      await event.userChoice;
      installButton.hidden = true;
    } else
      showHelp(
        'Install app',
        /iPhone|iPad|iPod/.test(navigator.userAgent)
          ? 'Open this site in Safari, tap Share, then Add to Home Screen.'
          : 'In Chrome, open the ⋮ menu and choose Install app or Add to Home screen.',
      );
  };
  installButton.addEventListener('click', () => void install());
  settingsButton.addEventListener('click', () => void install());
  window.addEventListener('online', () => {
    connectivity();
    void onResume();
  });
  window.addEventListener('offline', connectivity);
  window.addEventListener('pageshow', () => {
    if (navigator.onLine !== false) void onResume();
  });
  navigator.serviceWorker?.addEventListener('message', (event) => {
    if (event.data?.type === 'mailbox_changed') void onPush();
  });
  labels();
}
