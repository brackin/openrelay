// @ts-check
// App experience: install prompt, standalone state, offline banner and viewport height.
// Each page bundle registers the push service worker.
import { viewportBox } from './dom.js';

/**
 * @typedef {{settingsButton: HTMLElement, banner: HTMLElement, showHelp:(title:string,body:string)=>void}} AppExperience
 * @typedef {Event & {prompt:()=>Promise<unknown>}} InstallPrompt
 */
/** @param {{matchMedia?:typeof matchMedia,navigator?:Navigator & {standalone?:boolean}}} environment */
export const standaloneApp = (environment) =>
  environment.matchMedia?.('(display-mode: standalone)').matches ||
  environment.navigator?.standalone === true;
/** @param {Navigator} nav */
export const appleTouchDevice = (nav) =>
  /iPhone|iPad|iPod/.test(nav?.userAgent || '') ||
  (nav?.platform === 'MacIntel' && nav?.maxTouchPoints > 1);

export function wireAppViewport() {
  let previousHeight = 0;
  const viewport = () => {
    // Follow the keyboard, but let the browser pan and magnify an existing layout on zoom.
    if ((window.visualViewport?.scale ?? 1) > 1.01) return;
    const { top, height } = viewportBox();
    document.documentElement.style.setProperty('--app-height', `${height}px`);
    document.documentElement.style.setProperty('--viewport-top', `${Math.max(0, top)}px`);
    // Focus can precede the keyboard. Reveal the field as its dialog shrinks,
    // then leave scrolling and panning to the user.
    const field = document.activeElement;
    if (height < previousHeight && field?.matches('dialog[open] :read-write'))
      field.scrollIntoView({ block: 'nearest' });
    previousHeight = height;
  };
  window.addEventListener('pageshow', viewport);
  window.addEventListener('resize', viewport);
  window.visualViewport?.addEventListener('resize', viewport);
  window.visualViewport?.addEventListener('scroll', viewport);
  viewport();
}

/** @param {AppExperience} options */
function wireInstall({ settingsButton, showHelp }) {
  /** @type {InstallPrompt | null} */
  let deferred = null;
  const labels = () => {
    settingsButton.textContent = standaloneApp(window) ? 'App installed' : 'Install app';
  };
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = /** @type {InstallPrompt} */ (e);
  });
  window.addEventListener('appinstalled', () => {
    deferred = null;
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
    } else
      showHelp(
        'Install app',
        appleTouchDevice(navigator)
          ? 'Open this site in Safari, tap Share, then Add to Home Screen.'
          : 'In Chrome, open the ⋮ menu and choose Install app or Add to Home screen.',
      );
  };
  settingsButton.addEventListener('click', () => void install());

  labels();
}

/** @param {AppExperience} options */
export function createAppExperience(options) {
  const { banner } = options;
  wireAppViewport();
  wireInstall(options);
  banner.textContent = 'You’re offline. Your draft is saved; reconnect to send.';
  const connectivity = () => {
    banner.hidden = navigator.onLine !== false;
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
