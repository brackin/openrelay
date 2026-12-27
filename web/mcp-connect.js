// @ts-check
// MCP browser consent page (/mcp-connect.html): consent and redirect for one request.
// Signed-out owners go to the one sign-in page, which returns here.
import { $, returnFocus, wireSkipLink } from './shared/dom.js';
import { createApiClient } from './shared/api-client.js';
import { createIconPicker } from './settings/settings-content.js';
const requestValues = new URL(location.href).searchParams.getAll('request');
const requestId =
  requestValues.length === 1 && requestValues[0].length <= 256 ? requestValues[0] : '';
const select = $('select#agent-select'),
  name = $('input#agent-name'),
  role = $('textarea#agent-role'),
  voice = $('textarea#agent-voice'),
  approve = $('button#approve'),
  note = $('#selected-agent-note');
const localHosts = ['localhost', '127.0.0.1', '[::1]'];
const icons = createIconPicker({ container: $('#new-agent-icons'), name, newAgent: true });
/** @typedef {{request_id:string, client:{name:string,redirect_uri:string,redirect_host:string},
 * agents:{id:string,name:string}[], expires_at:string}} Consent */
/** @type {Consent|null} */
let details = null;
let busy = false;
const api = createApiClient();
wireSkipLink();

$('#workspace-host').textContent = location.hostname;

/** @param {'loading' | 'consent' | 'unavailable' | 'redirecting'} section */
function show(section) {
  $('#page-title').textContent = {
    loading: 'Connect an app',
    consent: 'Connect an app',
    unavailable: 'Connection unavailable',
    redirecting: 'Connection approved',
  }[section];
  for (const id of ['loading', 'consent', 'unavailable', 'redirecting'])
    $('#' + id).hidden = id !== section;
}

/** @type {Record<number,string>} */
const statusText = {
  410: 'This connection request has expired or already been used. Return to your app and start connecting again.',
  400: 'This connection request is incomplete or invalid. Return to your app and start connecting again.',
  429: 'There have been too many connection attempts. Please wait a little, then try again.',
};
/** @param {Error & {status?:number}} error @param {string} fallback */
const errorText = (error, fallback) => statusText[error.status ?? 0] ?? fallback;

/** @param {string} message */
function unavailable(message, retry = false) {
  $('#unavailable-message').textContent = message;
  $('#retry').hidden = !retry;
  show('unavailable');
}
/** A signed-out person signs in and returns; only the owner can approve; handle covers the rest. @param {Error & {status?:number}} error @param {() => void} handle */
function failed(error, handle) {
  if (error.status === 401)
    location.replace(
      '/manage.html#return=' + encodeURIComponent(location.pathname + location.search),
    );
  else if (error.status === 403)
    unavailable(
      'Only the workspace owner can approve app connections. Sign in as the owner, then connect again from your app.',
    );
  else handle();
}

function updateChoice() {
  const isNew = select.value === '__new__',
    selected = details?.agents.find((agent) => agent.id === select.value);
  $('#new-agent').hidden = !isNew;
  name.disabled = !isNew || busy;
  role.disabled = voice.disabled = name.disabled;
  $('fieldset#new-agent-profile').disabled = name.disabled;
  name.required = isNew;
  note.hidden = !selected;
  note.textContent = selected
    ? `This app will use ${selected.name}’s identity and will be able to read its existing conversations.`
    : '';
  approve.disabled = busy || !(selected || (isNew && name.value.trim()));
}

/** @param {Consent} result */
function renderConsent(result) {
  if (result?.request_id !== requestId || !result.client || !Array.isArray(result.agents))
    throw new Error('Invalid connection response');
  details = result;
  $('#app-name').textContent = result.client.name;
  $('#callback-host').textContent = result.client.redirect_host;
  const loopback = localHosts.includes(new URL(result.client.redirect_uri).hostname);
  const loopbackNotice = $('#loopback-notice');
  loopbackNotice.hidden = !loopback;
  loopbackNotice.textContent = loopback
    ? `Local app (${result.client.redirect_host}): grants MCP tools on this computer, not cloud MCP Events. For automatic replies here, use openrelay listen (or connect via ChatGPT Plugins for Dot cloud events).`
    : '';
  select.replaceChildren(
    new Option('Choose an agent', ''),
    ...result.agents.map((agent) => new Option(agent.name, agent.id)),
    new Option('Create a new agent…', '__new__'),
  );
  const firstAgent = result.agents.length === 0;
  $('#agent-choice').hidden = firstAgent;
  if (firstAgent) select.value = '__new__';
  const expiry = new Date(result.expires_at);
  $('#expires-at').textContent = Number.isNaN(expiry.getTime())
    ? ''
    : `This request expires at ${expiry.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.`;
  $('#consent-error').hidden = true;
  updateChoice();
  show('consent');
}

async function loadRequest() {
  if (!requestId) {
    unavailable(
      'Start the connection from your agent app. Its sign-in button will bring you here to approve access.',
    );
    return;
  }
  show('loading');
  try {
    renderConsent(await api(`/mcp/oauth/request?request_id=${encodeURIComponent(requestId)}`));
  } catch (error) {
    failed(error, () =>
      unavailable(
        errorText(error, 'The connection request couldn’t be loaded. Please try again.'),
        ![400, 410].includes(error.status),
      ),
    );
  }
}

select.addEventListener('change', () => {
  updateChoice();
  if (select.value === '__new__') name.focus();
});
name.addEventListener('input', updateChoice);

/**
 * The app's return address, only if it is the registered callback over HTTPS (or HTTP on this
 * computer) without credentials or a fragment.
 * @param {string} redirectUrl @param {string} registered
 */
function returnAddress(redirectUrl, registered) {
  const target = new URL(redirectUrl),
    expected = new URL(registered);
  const permittedProtocol =
    target.protocol === 'https:' ||
    (target.protocol === 'http:' && localHosts.includes(target.hostname));
  if (
    !permittedProtocol ||
    target.username ||
    target.password ||
    target.hash ||
    target.origin !== expected.origin ||
    target.pathname !== expected.pathname
  )
    throw new Error('Unexpected return address');
  return target;
}

$('#consent-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (busy || approve.disabled || !details) return;
  const registered = details.client.redirect_uri;
  const instructions = role.value.trim();
  const tone = voice.value.trim();
  const data =
    select.value === '__new__'
      ? {
          request_id: requestId,
          name: name.value.trim(),
          avatar: icons.value,
          ...(instructions ? { instructions } : {}),
          ...(tone ? { voice: tone } : {}),
        }
      : { request_id: requestId, agent_id: select.value };
  busy = true;
  select.disabled = true;
  approve.textContent = 'Approving…';
  $('#consent-error').hidden = true;
  updateChoice();
  try {
    const target = returnAddress(
      (await api('/mcp/oauth/approve', { method: 'POST', data })).redirect_url,
      registered,
    );
    $('a#return-to-app').href = target.href;
    show('redirecting');
    location.assign(target.href);
  } catch (error) {
    failed(error, () => {
      if (error.status === 410) {
        unavailable(statusText[410]);
        return;
      }
      $('#consent-error').textContent = errorText(
        error,
        'The connection couldn’t be approved. Please try again.',
      );
      $('#consent-error').hidden = false;
    });
  } finally {
    busy = false;
    select.disabled = false;
    approve.textContent = 'Approve connection';
    updateChoice();
    returnFocus(approve);
  }
});

$('#retry').addEventListener('click', loadRequest);
void loadRequest();
