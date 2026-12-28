// @ts-check
// The one sign-in page (/manage.html): owner setup, sign-in, human and agent invitations.
// Signed in, it opens #return=<path>, a saved destination, or Settings → Workspace.
import { createApiClient } from './shared/api-client.js';
import { exchangeKey, restoreAccount } from './shared/browser-session.js';
import { createAccount, SETUP_PROOF } from './shared/account-recovery.js';
import { inviteCommand } from './settings/agent-handoff.js';
import { closeModal, showSecret } from './shared/modal.js';
import { $, wireSkipLink } from './shared/dom.js';
import { wireSubmitShortcut } from './shared/submit-shortcut.js';
/** @type {{ authMode: keyof typeof AUTH_MODES, destination: string | null, flow: AbortController }} */
const state = {
  authMode: 'login',
  destination: null,
  flow: new AbortController(),
};
const api = createApiClient();
wireSubmitShortcut();
wireSkipLink();
// Each sign-in form mode: the key field's placeholder and the text of each element, by ID.
// Setup and invitations also ask for a name.
const AUTH_MODES = {
  setup: {
    placeholder: 'Paste your setup secret',
    'auth-title': 'Create your private workspace',
    'auth-description': 'Start on your own. Invite people or connect agents when you’re ready.',
    'key-label': 'Setup secret',
    'auth-submit': 'Create workspace',
    'auth-switch': 'I have an invitation',
  },
  invite: {
    placeholder: 'agi_…',
    'auth-title': 'Join the conversation',
    'auth-description': 'Enter your name and one-time invitation code.',
    'key-label': 'Invitation code',
    'auth-submit': 'Accept invitation',
    'auth-switch': 'I already have an access key',
  },
  login: {
    placeholder: 'agt_…',
    'auth-title': 'Open your workspace',
    'auth-description': 'Enter the access key you saved when you joined.',
    'key-label': 'Access key',
    'auth-submit': 'Open workspace',
    'auth-switch': 'I have an invitation',
  },
};
// A new link supersedes the previous form, its cookie exchange and any open key dialog.
function beginFlow() {
  state.flow.abort();
  closeModal();
  state.flow = new AbortController();
  return state.flow.signal;
}
/** @param {boolean} busy */
function submitting(busy) {
  $('button#auth-submit').disabled = $('button#auth-switch').disabled = busy;
}
/** @param {keyof typeof AUTH_MODES | 'agent-invite'} mode */
function showOnboarding(mode) {
  const agentInvite = mode === 'agent-invite';
  const form = $('form#auth-form'),
    skip = $('a.skip-link');
  form.reset();
  form.hidden = agentInvite;
  skip.href = agentInvite ? '#agent-invite' : '#onboarding';
  skip.textContent = agentInvite ? 'Skip to invitation' : 'Skip to sign-in';
  $('#agent-invite').hidden = !agentInvite;
  $('#onboarding').hidden = false;
  $('#onboarding').dataset.mode = mode;
  $('#setup-help').hidden = mode !== 'setup';
  $('#auth-switch').hidden = agentInvite || mode === 'setup';
}
/** @param {keyof typeof AUTH_MODES} mode */
function authMode(mode) {
  state.authMode = mode;
  showOnboarding(mode);
  $('#invite-command').textContent = '';
  $('#auth-error').textContent = '';
  $('#setup-key-hint').hidden = mode !== 'setup';
  const { placeholder, ...text } = AUTH_MODES[mode];
  for (const [id, value] of Object.entries(text)) $('#' + id).textContent = value;
  $('#name-label').hidden = mode === 'login';
  $('input#auth-name').required = mode !== 'login';
  $('input#auth-key').placeholder = placeholder;
}
// The code came from a link this page has already cleared, so looking at sign-in keeps it.
let invitation = '';
$('#auth-switch').addEventListener('click', () => {
  const key = $('input#auth-key');
  if (state.authMode === 'invite') {
    invitation = key.value;
    authMode('login');
  } else {
    authMode('invite');
    key.value = invitation;
  }
});
/** @param {import('./shared/api-client.js').ApiError} error */
function showSignInError(error) {
  if (state.authMode === 'setup' && error.code === 'already_initialized') {
    sessionStorage.removeItem(SETUP_PROOF);
    authMode('login');
    $('#auth-error').textContent =
      'This workspace already has an owner. Use the access key saved during setup.';
    return;
  }
  $('#auth-error').textContent =
    state.authMode === 'setup' && error.status === 403
      ? 'That setup secret doesn’t match this server. Check the value after SETUP_SECRET= and try again.'
      : error.message;
  if (state.authMode === 'setup') $('details#setup-help').open = true;
}
// Accept a pasted .dev.vars line as well as a raw setup secret.
function formCredential() {
  const credential = $('input#auth-key').value.trim();
  if (state.authMode !== 'setup') return credential;
  return credential
    .replace(/^SETUP_SECRET\s*=\s*/, '')
    .replace(/^(['"])(.*)\1$/, '$2')
    .trim();
}

/** @param {AbortSignal} signal */
async function submitForm(signal) {
  const credential = formCredential();
  let account;
  if (state.authMode !== 'login') {
    const name = $('input#auth-name').value.trim();
    account = await createAccount(api, { mode: state.authMode, name, credential }, signal);
    if (signal.aborted) return;
    await showSecret({
      title: 'Save your access key',
      description: 'Save this sign-in key in a password manager. You’ll only see it once.',
      label: 'Access key',
      value: account.key,
    });
    if (signal.aborted) return;
    account.forget();
    // Setup and invitations are single-use. A failed session needs the saved key.
    authMode('login');
    state.destination ||= '/';
  }
  await signIn(account?.key ?? credential, signal, account?.id);
}
$('#auth-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if ($('button#auth-submit').disabled) return;
  const signal = beginFlow();
  $('#auth-error').textContent = '';
  submitting(true);
  try {
    await submitForm(signal);
  } catch (error) {
    if (!signal.aborted) showSignInError(error);
  } finally {
    if (!signal.aborted) submitting(false);
  }
});
// A page that rejects a session /me accepts would bounce back here forever, so an automatic return
// to the same place within a few seconds stops on the sign-in form instead.
const BOUNCE_MS = 10000;
/** @param {string} target */
function bounced(target) {
  try {
    const last = JSON.parse(sessionStorage.getItem('openrelay.return') ?? 'null');
    sessionStorage.setItem('openrelay.return', JSON.stringify({ target, at: Date.now() }));
    return last?.target === target && Date.now() - last.at < BOUNCE_MS;
  } catch {
    return false;
  }
}
/** @param {string} key @param {AbortSignal} signal @param {string} [expected] */
async function signIn(key, signal, expected) {
  const id = await exchangeKey(api, key, { signal, expected });
  if (signal.aborted) return;
  $('input#auth-key').value = '';
  await restoreAccount(api, signal, id);
  if (!signal.aborted) continueSession(false);
}
/** @param {boolean} automatic */
function continueSession(automatic) {
  const target = state.destination || '/agents.html#access';
  if (automatic && bounced(target)) {
    try {
      sessionStorage.removeItem('openrelay.return');
    } catch {
      /* storage unavailable */
    }
    authMode('login');
    $('#auth-error').textContent =
      'That page could not open with this session. Sign in again, or open Settings.';
    return;
  }
  location.replace(target);
}

// Other pages send signed-out people here with #return=<same-origin path>.
/** @param {string|null} value */
function returnPath(value) {
  if (!value?.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return null;
  const url = new URL(value, location.origin);
  return url.origin === location.origin ? url.pathname + url.search + url.hash : null;
}
/** @param {URLSearchParams} params */
function destination(params) {
  const target = new URLSearchParams();
  for (const key of ['thread', 'topic', 'message']) {
    const value = params.get(key);
    if (value) target.set(key, value);
  }
  return '/' + (target.size ? '#' + target : '');
}
// The page a link names: a conversation, an agent, an agent to wake, or the network views.
/** @param {URLSearchParams} params */
function linkedDestination(params) {
  if (params.has('thread') || params.has('topic')) return destination(params);
  const agent = params.get('agent'),
    wake = params.get('wake-agent');
  if (agent) return '/agents.html#agent=' + encodeURIComponent(agent);
  if (wake) return '/agents.html#wake-agent=' + encodeURIComponent(wake);
  if (params.has('receiving') || params.get('view') === 'receiving')
    return '/agents.html#receiving';
  if (params.has('network') || params.get('view') === 'network') return '/agents.html';
  return null;
}
// The credentials a link may carry: an access key, an agent's invitation or a person's.
/** @param {URLSearchParams} params */
function linkCredentials(params) {
  const key = params.get('access_key') || params.get('key'),
    agentInvite = params.get('agent-invite'),
    invite = params.get('invite');
  return { key, agentInvite, invite, credential: Boolean(key || agentInvite || invite) };
}
// A link to another page goes there now, unless it carries a credential or a wake request to
// handle first. Otherwise that page, or a return path, is where to go after signing in.
// Returns whether the page is leaving.
/** @param {URLSearchParams} params @param {boolean} credential */
function leavesForLink(params, credential) {
  state.destination = linkedDestination(params) ?? state.destination;
  if (state.destination && !params.get('wake-agent') && !credential) {
    location.replace(state.destination);
    return true;
  }
  state.destination = returnPath(params.get('return')) || state.destination;
  return false;
}
// Without a link: first-run setup, or sign in with an existing session.
/** @param {AbortSignal} signal */
async function startUnlinked(signal) {
  // Resolve initialization and the session together, but setup always wins.
  const [status, session] = await Promise.allSettled([
    api('/status', { signal }),
    restoreAccount(api, signal),
  ]);
  if (signal.aborted) return;
  if (status.status === 'rejected') throw status.reason;
  if (typeof status.value.initialized !== 'boolean')
    throw new Error('Couldn’t confirm workspace setup. Please try again.');
  if (!status.value.initialized) {
    authMode('setup');
    return;
  }
  if (session.status === 'rejected') throw session.reason;
  continueSession(true);
}
/** @param {import('./shared/api-client.js').ApiError} error */
function showBootError(error) {
  let resume = false;
  try {
    resume = Boolean(sessionStorage.getItem(SETUP_PROOF));
  } catch {}
  authMode(resume ? 'setup' : 'login');
  if (error.status !== 401) $('#auth-error').textContent = error.message;
}
async function boot() {
  const signal = beginFlow();
  const current = () => !signal.aborted;
  invitation = '';
  $('#onboarding').hidden = true;
  submitting(false);
  try {
    const params = new URLSearchParams(location.hash.slice(1));
    const { key, agentInvite, invite, credential } = linkCredentials(params);
    if (leavesForLink(params, credential)) return;
    if (credential) history.replaceState(null, '', location.pathname + location.search);
    if (key) {
      await signIn(key, signal);
      return;
    }
    if (agentInvite) {
      await showAgentInvitation(agentInvite, params.get('skill-host'), signal);
      return;
    }
    if (invite) {
      authMode('invite');
      $('input#auth-key').value = invite;
      return;
    }
    await startUnlinked(signal);
  } catch (error) {
    if (current()) showBootError(error);
  } finally {
    $('#boot-state').hidden = true;
  }
}
window.addEventListener('hashchange', () => {
  state.destination = null;
  void boot();
});
/** @param {string} code @param {string | null} host @param {AbortSignal} signal */
async function showAgentInvitation(code, host, signal) {
  showOnboarding('agent-invite');
  const retry = $('button#invite-retry');
  retry.hidden = true;
  $('#invite-error').hidden = true;
  $('#invite-steps').hidden = true;
  $('#invite-copy-status').textContent = '';
  $('#invite-command').textContent = '';
  $('#invite-summary').textContent = 'Checking this invitation…';
  try {
    const resolved = await api('/pairings/resolve', { method: 'POST', data: { code } });
    if (signal.aborted) return;
    $('#invite-summary').textContent =
      `This invitation is open until ${new Date(resolved.invitation.expires_at).toLocaleString()}. Follow the steps below to join.`;
    $('#invite-command').textContent = inviteCommand(location.origin, code, host || '');
    $('#invite-steps').hidden = false;
  } catch (error) {
    if (signal.aborted) return;
    const transient = !error.status || [408, 429].includes(error.status) || error.status >= 500;
    $('#invite-summary').textContent = transient
      ? 'Couldn’t check this invitation. Keep this tab open and retry when connected.'
      : 'This invitation link cannot be used.';
    const detail = $('#invite-error');
    detail.hidden = false;
    detail.textContent =
      error.status === 410
        ? 'It is invalid, already used or expired. If setup was interrupted, check the saved profile or retry the original command on the same device. Otherwise ask the owner for a new link.'
        : error.message;
    if (transient) {
      // The address bar is already clear. Keep the code only for this sign-in flow.
      retry.hidden = false;
      retry.addEventListener('click', () => void showAgentInvitation(code, host, signal), {
        once: true,
        signal,
      });
    }
  }
}
$('#invite-back').addEventListener('click', () => {
  beginFlow();
  authMode('login');
});
$('#copy-invite-command').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('#invite-command').textContent);
    $('#invite-copy-status').textContent = 'Copied. Run it in the invited Agent’s terminal.';
  } catch {
    $('#invite-copy-status').textContent = 'Select and copy the command above manually.';
  }
});
void boot();
