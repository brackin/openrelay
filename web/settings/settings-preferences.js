// @ts-check
import { $ } from '../shared/dom.js';
import { api, state, isOwner } from './settings-session.js';
import { unauthorized } from '../shared/api-client.js';
import { createInboxBadge } from '../inbox/inbox-badge.js';
// Browser notifications for this person. The badge's push controller owns the state.
const pushButton = $('button#browser-push-button'),
  pushHelp = $('#browser-push-help');
export const badge = createInboxBadge({ api, onPushChange: renderPush });
pushHelp.textContent =
  /Safari/.test(navigator.userAgent) && !/Chrome|Chromium|Edg/.test(navigator.userAgent)
    ? 'In Safari, open Settings → Websites → Notifications and allow Relay. Then return here.'
    : 'Open site controls beside the address bar, then Site settings → Notifications → Allow. Return here to finish setup.';
/** @type {Record<string, string>} */
const pushLabels = {
  on: 'Turn off',
  enabling: 'Updating…',
  error: 'Retry',
  blocked: 'How to allow',
};
/** @param {{ state: string, message?: string }} status */
function renderPush({ state: mode, message } = badge.push.status()) {
  const card = $('#browser-push');
  card.dataset.state = mode;
  card.setAttribute('aria-busy', String(mode === 'enabling'));
  $('#browser-push-status').textContent =
    message || (mode === 'on' ? 'Enabled for this browser.' : 'Get alerts outside this tab.');
  pushButton.textContent = pushLabels[mode] ?? 'Enable';
  pushButton.disabled = mode === 'enabling';
  pushButton.hidden = mode === 'unsupported';
  if (mode === 'blocked') {
    pushButton.setAttribute('aria-controls', pushHelp.id);
    pushButton.setAttribute('aria-expanded', String(!pushHelp.hidden));
  } else {
    pushHelp.hidden = true;
    pushButton.removeAttribute('aria-controls');
    pushButton.removeAttribute('aria-expanded');
  }
}
pushButton.addEventListener('click', () => {
  const push = badge.push,
    mode = push.status().state;
  if (mode === 'blocked') {
    pushHelp.hidden = !pushHelp.hidden;
    renderPush();
    return;
  }
  if (mode === 'on') void push.disable();
  else if (mode === 'error') void push.retry();
  else void push.enable();
});

// OpenRelay CLI updates: the CLI this workspace offers and whether agents may update their own.
const selfUpdate = $('input#cli-self-update');
/** @type {string | null} */
let cliVersion = null;
let checkingCLI = false;
let policyVersion = '0';
/** @param {string} text */
function cliStatus(text) {
  $('#cli-updates-status').textContent = text;
}
/** @param {{ allowed: boolean,updated_at?:string|null }} choice */
function renderSelfUpdate({ allowed, updated_at }) {
  policyVersion = updated_at ?? '0';
  selfUpdate.checked = allowed;
  selfUpdate.disabled = false;
  $('#cli-updates').setAttribute('aria-busy', 'false');
  const offered = cliVersion ? `CLI ${cliVersion}. ` : '';
  cliStatus(
    offered +
      (allowed
        ? 'Installed clients update automatically on their next check. Older clients can run openrelay update once.'
        : 'Automatic updates are off. Agents keep their installed version.'),
  );
}
$('details#cli-updates').addEventListener('toggle', loadSelfUpdate);

function needsRelease() {
  return (
    isOwner() &&
    $('details#cli-updates').open &&
    selfUpdate.disabled &&
    cliVersion === null &&
    !checkingCLI
  );
}
async function loadSelfUpdate() {
  if (!needsRelease()) return;
  checkingCLI = true;
  const epoch = state.epoch;
  try {
    const release = await api('/client/release');
    if (epoch !== state.epoch) return;
    cliVersion = typeof release.version === 'string' ? release.version : null;
    renderSelfUpdate(release.self_update);
  } catch (error) {
    if (epoch !== state.epoch) return;
    if (unauthorized(error)) return;
    $('#cli-updates').setAttribute('aria-busy', 'false');
    cliStatus('Couldn’t check CLI updates. Close and reopen this section to try again.');
  } finally {
    checkingCLI = false;
  }
}
selfUpdate.addEventListener('change', async () => {
  if (!isOwner()) return;
  const allowed = selfUpdate.checked,
    epoch = state.epoch;
  selfUpdate.disabled = true;
  $('#cli-updates').setAttribute('aria-busy', 'true');
  cliStatus('Saving…');
  try {
    const result = await api('/client/self-update', {
      method: 'PUT',
      expected: policyVersion,
      data: { allowed },
    });
    if (epoch === state.epoch) renderSelfUpdate(result.self_update);
  } catch (error) {
    if (epoch !== state.epoch) return;
    renderSelfUpdate({ allowed: !allowed, updated_at: policyVersion });
    if (!unauthorized(error)) cliStatus('The setting wasn’t saved. ' + error.message);
  }
});

export function resetPreferences() {
  badge.setIdentity(null);
  $('details#cli-updates').open = false;
  selfUpdate.disabled = true;
  cliVersion = null;
}
