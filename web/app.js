// @ts-check
// The one sign-in page (/manage.html): owner setup, sign-in, human and agent invitations.
// Signed in, it opens #return=<path>, a saved destination, or Settings → Workspace.
import { createApiClient } from './shared/api-client.js';
import { inviteCommand } from './settings/agent-handoff.js';
import { closeModal, showSecret } from './shared/modal.js';
import { $, el } from './shared/dom.js';
import { wireSubmitShortcut } from './shared/submit-shortcut.js';
/**
 * @type {{ authMode: keyof typeof AUTH_MODES, inviteCode: string | null, inviteGeneration: number, destination: string | null,
 *   epoch: number, navigation: number }}
 */
const state = {
  authMode: 'login',
  inviteCode: null,
  inviteGeneration: 0,
  destination: null,
  epoch: 0,
  navigation: 0,
};
const api = createApiClient({ includeErrorCode: true });
wireSubmitShortcut();
function invalidateInvitation() {
  state.inviteGeneration++;
  state.inviteCode = null;
}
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
/** @param {keyof typeof AUTH_MODES} mode */
function authMode(mode) {
  invalidateInvitation();
  state.epoch++;
  closeModal();
  state.authMode = mode;
  $('form#auth-form').reset();
  $('#invite-command').textContent = '';
  $('.skip-link').setAttribute('href', '#onboarding');
  $('.skip-link').textContent = 'Skip to sign-in';
  $('#agent-invite').hidden = true;
  $('#onboarding').hidden = false;
  $('#auth-error').textContent = '';
  $('#onboarding').dataset.mode = mode;
  $('#setup-help').hidden = mode !== 'setup';
  $('#setup-key-hint').hidden = mode !== 'setup';
  const { placeholder, ...text } = AUTH_MODES[mode];
  for (const [id, value] of Object.entries(text)) $('#' + id).textContent = value;
  $('#auth-form').hidden = false;
  $('#name-label').hidden = mode === 'login';
  $('input#auth-name').required = mode !== 'login';
  $('input#auth-key').placeholder = placeholder;
  $('#auth-switch').hidden = mode === 'setup';
}
$('#auth-switch').addEventListener('click', () =>
  authMode(state.authMode === 'invite' ? 'login' : 'invite'),
);
/** @param {import('./shared/api-client.js').ApiError} error */
function showSignInError(error) {
  if (state.authMode === 'setup' && error.code === 'already_initialized') {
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
$('#auth-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('#auth-error').textContent = '';
  $('button#auth-submit').disabled = true;
  $('button#auth-switch').disabled = true;
  try {
    let accessKey = $('input#auth-key').value.trim();
    if (state.authMode === 'setup')
      accessKey = accessKey
        .replace(/^SETUP_SECRET\s*=\s*/, '')
        .replace(/^(['"])(.*)\1$/, '$2')
        .trim();
    const named = state.authMode !== 'login';
    if (named) {
      const name = $('input#auth-name').value.trim();
      const result = await api(state.authMode === 'setup' ? '/setup' : '/invites/redeem', {
        method: 'POST',
        data:
          state.authMode === 'setup'
            ? { name, setup_secret: accessKey }
            : { name, code: accessKey },
      });
      accessKey = result.access_key;
      await showSecret(
        'Save your access key',
        'Save this sign-in key in a password manager. You’ll only see it once.',
        accessKey,
      );
      // Setup and invitations are single-use. A failed session needs the saved key.
      authMode('login');
      state.destination ||= '/';
    }
    await api('/session', { method: 'POST', data: { access_key: accessKey } });
    $('input#auth-key').value = '';
    await enter();
  } catch (error) {
    showSignInError(error);
  } finally {
    $('button#auth-submit').disabled = false;
    $('button#auth-switch').disabled = false;
  }
});
// A page that rejects a session /me accepts would bounce back here forever, so an automatic return
// to the same place within a few seconds stops on the sign-in form instead.
const BOUNCE_MS = 10000;
function bounced(target) {
  try {
    const last = JSON.parse(sessionStorage.getItem('openrelay.return') ?? 'null');
    sessionStorage.setItem('openrelay.return', JSON.stringify({ target, at: Date.now() }));
    return last?.target === target && Date.now() - last.at < BOUNCE_MS;
  } catch {
    return false;
  }
}
async function enter() {
  invalidateInvitation();
  const epoch = state.epoch,
    navigation = state.navigation;
  await api('/me');
  if (epoch !== state.epoch || navigation !== state.navigation) return;
  continueSession(false);
}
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
function returnPath(value) {
  if (!value?.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return null;
  const url = new URL(value, location.origin);
  return url.origin === location.origin ? url.pathname + url.search + url.hash : null;
}
function destination(params) {
  const target = new URLSearchParams();
  for (const key of ['thread', 'topic', 'message'])
    if (params.get(key)) target.set(key, params.get(key));
  return '/' + (target.size ? '#' + target : '');
}
// The page a link names: a conversation, an agent, an agent to wake, or the network views.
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
function linkCredentials(params) {
  const key = params.get('access_key') || params.get('key'),
    agentInvite = params.get('agent-invite'),
    invite = params.get('invite');
  return { key, agentInvite, invite, credential: Boolean(key || agentInvite || invite) };
}
// A link to another page goes there now, unless it carries a credential or a wake request to
// handle first. Otherwise that page, or a return path, is where to go after signing in.
// Returns whether the page is leaving.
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
async function startUnlinked(current) {
  // Resolve initialization and the session together, but setup always wins.
  const [status, session] = await Promise.allSettled([api('/status'), api('/me')]);
  if (!current()) return;
  if (status.status === 'rejected') throw status.reason;
  if (!status.value.initialized) {
    authMode('setup');
    return;
  }
  if (session.status === 'rejected') throw session.reason;
  continueSession(true);
}
async function boot() {
  const navigation = ++state.navigation,
    epoch = state.epoch;
  const current = () => navigation === state.navigation && epoch === state.epoch;
  invalidateInvitation();
  try {
    const params = new URLSearchParams(location.hash.slice(1));
    const { key, agentInvite, invite, credential } = linkCredentials(params);
    if (leavesForLink(params, credential)) return;
    if (credential) history.replaceState(null, '', location.pathname + location.search);
    if (key) {
      await api('/session', { method: 'POST', data: { access_key: key } });
      if (current()) await enter();
      return;
    }
    if (agentInvite) {
      await showAgentInvitation(agentInvite, params.get('skill-host'));
      return;
    }
    if (invite) {
      authMode('invite');
      $('input#auth-key').value = invite;
      return;
    }
    await startUnlinked(current);
  } catch (error) {
    if (current()) {
      authMode('login');
      if (error.status !== 401) $('#auth-error').textContent = error.message;
    }
  } finally {
    $('#boot-state').hidden = true;
  }
}
window.addEventListener('hashchange', () => {
  state.destination = null;
  void boot();
});
function renderInviteStatic(code, host) {
  const steps = [
    'Copy the complete command below to the invited Agent.',
    'The Agent runs it once to install the CLI, connect and install the communication skill.',
    'Check the agent’s identity and instructions, then send a Test message from Settings → Agents.',
  ];
  $('#invite-steps-list').replaceChildren(...steps.map((step) => el('li', '', step)));
  $('#invite-command').textContent = inviteCommand(location.origin, code, host);
  $('#invite-limits').textContent =
    'Invitations expire in 24 hours and bind one device. Connected identities remain usable until revoked.';
  $('#invite-runtime').textContent =
    'Opening this page does not install software or start background checks. Compatible apps can add a wake-up connection separately.';
  const docs = el('span');
  docs.append(
    'Full instructions: ',
    el('a', '', 'Agent connection guide', { href: '/agent-guide.md' }),
    ' · ',
    el('a', '', 'Developer documentation', { href: '/protocol.html' }),
  );
  $('#invite-docs-links').replaceChildren(docs);
}
async function showAgentInvitation(code, host) {
  const generation = ++state.inviteGeneration,
    epoch = state.epoch;
  const current = () =>
    generation === state.inviteGeneration && epoch === state.epoch && state.inviteCode === code;
  state.inviteCode = code;
  $('form#auth-form').reset();
  $('.skip-link').textContent = 'Skip to invitation';
  $('#onboarding').dataset.mode = 'agent-invite';
  $('#onboarding').hidden = false;
  $('#auth-form').hidden = true;
  $('#auth-switch').hidden = true;
  $('#setup-help').hidden = true;
  $('#agent-invite').hidden = false;
  /** @type {HTMLAnchorElement} The skip link is a link. */ ($('.skip-link')).href =
    '#agent-invite';
  $('#invite-error').hidden = true;
  $('#invite-steps').hidden = false;
  $('#invite-copy-status').textContent = '';
  renderInviteStatic(code, host || '');
  $('#invite-summary').textContent = 'Checking this invitation…';
  try {
    const resolved = await api('/pairings/resolve', { method: 'POST', data: { code } });
    if (!current()) return;
    $('#invite-summary').textContent =
      `This invitation is open until ${new Date(resolved.invitation.expires_at).toLocaleString()}. Follow the steps below to join.`;
  } catch (error) {
    if (!current()) return;
    $('#invite-steps').hidden = true;
    $('#invite-summary').textContent = 'This invitation link cannot be used.';
    const detail = $('#invite-error');
    detail.hidden = false;
    detail.textContent =
      error.status === 410
        ? 'It is invalid, already used by another device, or expired. Ask for a new invitation link.'
        : error.message;
  }
}
$('#invite-back').addEventListener('click', () => {
  $('#agent-invite').hidden = true;
  $('#auth-form').hidden = false;
  state.inviteCode = null;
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
