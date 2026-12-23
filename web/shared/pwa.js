// @ts-check
// App experience: install prompt, standalone state, offline banner and viewport height.
// Each page bundle registers the push service worker.
import { viewportBox } from './dom.js';

/** @param {any} environment */
export const standaloneApp = (environment) =>
  environment.matchMedia?.('(display-mode: standalone)').matches ||
  environment.navigator?.standalone === true;
/** @param {any} nav */
export const appleTouchDevice = (nav) =>
  /iPhone|iPad|iPod/.test(nav?.userAgent || '') ||
  (nav?.platform === 'MacIntel' && nav?.maxTouchPoints > 1);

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

function wireInstall({ installButton, settingsButton, showHelp }) {
  let deferred;
  installButton.title = installButton.ariaLabel = 'Install app';
  const labels = () => {
    settingsButton.textContent = standaloneApp(window) ? 'App installed' : 'Install app';
  };
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = e;
    installButton.hidden = standaloneApp(window);
  });
  window.addEventListener('appinstalled', () => {
    deferred = null;
    installButton.hidden = true;
    labels();
  });
  const install = async () => {
    if (standaloneApp(window)) {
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
        appleTouchDevice(navigator)
          ? 'Open this site in Safari, tap Share, then Add to Home Screen.'
          : 'In Chrome, open the ⋮ menu and choose Install app or Add to Home screen.',
      );
  };
  installButton.addEventListener('click', () => void install());
  settingsButton.addEventListener('click', () => void install());

  labels();
}

export function createAppExperience(options) {
  const { banner } = options;
  wireAppViewport();
  wireInstall(options);
  banner.textContent = 'You’re offline. Your draft is saved; reconnect to send.';
  const connectivity = () => {
    banner.hidden = navigator.onLine !== false;
    document.body.classList.toggle('app-offline', !banner.hidden);
  };
  window.addEventListener('online', connectivity);
  window.addEventListener('offline', connectivity);
  window.addEventListener('pageshow', connectivity);
  connectivity();
}

// Help and Settings have no chat stream. Refresh visible data on return and
// every 30 seconds, without a separate interval per panel.
/**
 * @param {() => void} refresh
 * @param {() => void} [onVisibilityChange]
 */
export function watchPage(refresh, onVisibilityChange) {
  const tick = () => {
    if (!document.hidden && navigator.onLine) refresh();
  };
  const check = () => {
    onVisibilityChange?.();
    tick();
  };
  setInterval(tick, 30000);
  document.addEventListener('visibilitychange', check);
  window.addEventListener('online', check);
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) check();
  });
}
