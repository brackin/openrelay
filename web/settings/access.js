// @ts-check
// Settings → Workspace and connection diagnostics. The Settings session owns identity.
import { createAppExperience } from '../shared/pwa.js';
import { disableControls, renderRows, tree } from './settings-content.js';
import { ReceivingPage } from './receiving-status.js';
import { toast, openModal, field, closeModal, showSecret } from '../shared/modal.js';
import { $, el, button, returnFocus } from '../shared/dom.js';
import { unauthorized } from '../shared/api-client.js';
import { api, state, isOwner } from './settings-session.js';
import { personAvatar, renderAccount, renderPeople, editPrincipal } from './access-people.js';
/** @import {Principal} from './settings-session.js' */

/** @type {Principal[]} */ let principals = [];
/** @type {string | null} */ let view = null;
/** @type {symbol | null} */ let refreshRequest = null;
let navigation = 0,
  startingThread = false;
/** @type {{ id: string, name: string } | null} */ let filter = null;
const keys = $('details#access-keys');

/** Runs an action and reports a failure in a toast. @param {() => Promise<unknown>} work */
async function attempt(work) {
  const { epoch } = state;
  try {
    await work();
  } catch (error) {
    if (epoch === state.epoch && !unauthorized(error)) toast(error.message);
  }
}

// Coalesce background reads. A successful edit replaces a pending read, including its error.
function refreshAfterSave() {
  refreshRequest = null;
  return refresh();
}
export async function refresh() {
  if (!state.me || view !== 'access' || document.hidden || refreshRequest) return;
  const request = Symbol();
  refreshRequest = request;
  try {
    const directory = await api('/principals');
    if (request !== refreshRequest) return;
    applyDirectory(directory.items);
    await Promise.all([loadInvites(), loadKeys()]);
  } catch (error) {
    if (request === refreshRequest && !unauthorized(error)) toast(error.message);
  } finally {
    if (request === refreshRequest) refreshRequest = null;
  }
}
/** @param {Principal[]} items */
function applyDirectory(items) {
  principals = items;
  const me = principals.find((p) => p.id === state.me?.id);
  if (me) {
    state.me = me;
    renderAccount(me);
  }
  renderPrincipals();
}
/** @param {Principal} person */
function edit(person) {
  editPrincipal(person, refreshAfterSave);
}
/** @param {Principal} person */
function toggle(person) {
  if (person.active && !confirm(`Disable ${person.name} and revoke its access keys?`)) return;
  void attempt(async () => {
    await api(`/principals/${person.id}`, {
      method: 'PATCH',
      expected: person.revision,
      data: { active: !person.active },
    });
    await refreshAfterSave();
    // A disabled person's card is hidden unless the page is set to show them.
    returnFocus($(`[data-person="${CSS.escape(person.id)}"] summary`), $('#show-disabled'));
  });
}
function renderPrincipals() {
  renderPeople(principals, { start: startThread, starting: startingThread, edit, toggle });
}

export const receivingPage = new ReceivingPage({
  api,
  avatar: personAvatar,
  openWake: (agent) => {
    location.hash = 'wake-agent=' + encodeURIComponent(agent.id);
  },
  openConversation: async (pending) => {
    if (!pending?.thread_id) {
      toast('No pending conversation for this agent.');
      return;
    }
    const target = new URLSearchParams({ thread: pending.thread_id });
    if (pending.id) target.set('topic', pending.topic_root_id || pending.id);
    location.assign('/#' + target);
  },
});

// Leaving Workspace invalidates pending reads even on a round trip to the same tab.
function leaveWorkspace() {
  navigation++;
  refreshRequest = null;
  principals = [];
  resetKeys();
  keys.open = false;
  closeModal();
  for (const id of ['invite-list', 'principal-grid']) $('#' + id).replaceChildren();
}
export function reset() {
  leaveWorkspace();
  view = null;
  startingThread = false;
  receivingPage.reset();
  renderAccount(state.me);
  for (const node of document.querySelectorAll('.owner-only'))
    node.toggleAttribute('hidden', !isOwner());
  $('#logout').hidden = !state.me;
}
/** @param {string} next */
export function show(next) {
  if (view === next) return;
  if (view === 'receiving') receivingPage.stop();
  if (view === 'access') leaveWorkspace();
  else navigation++;
  view = next;
  if (view === 'access') {
    void refresh();
    if (filter) {
      keys.open = true;
      keys.querySelector('summary')?.focus();
      keys.scrollIntoView({ block: 'start' });
    }
  }
  if (view === 'receiving') receivingPage.render();
}
/** Opens a direct conversation. Signing out or leaving Workspace before it starts cancels the redirect. @param {string} id */
async function startThread(id) {
  if (!state.me || startingThread) return;
  const page = navigation,
    epoch = state.epoch;
  startingThread = true;
  disableControls('[data-start-thread]', true);
  await attempt(async () => {
    const result = await api('/threads', {
      method: 'POST',
      data: { kind: 'direct', members: [id] },
    });
    if (page === navigation) location.assign('/#thread=' + encodeURIComponent(result.thread.id));
  });
  if (epoch === state.epoch) {
    startingThread = false;
    disableControls('[data-start-thread]', false);
  }
}

/** @param {any} token */
function tokenRow(token) {
  const expired = token.expires_at && Date.parse(token.expires_at) <= Date.now();
  const revoke = button('Revoke', 'button secondary', async () => {
    if (
      !confirm(
        `Revoke “${token.label}” for ${token.principal_name}? Devices using this key will sign out.`,
      )
    )
      return;
    await attempt(async () => {
      await api(`/tokens/${token.id}`, { method: 'DELETE' });
      await loadKeys();
      toast('Key revoked.');
      returnFocus($('summary', keys));
    });
  });
  return tree(
    el('tr'),
    el('td', '', token.label),
    el('td', '', token.principal_name),
    el('td', '', token.revoked_at ? 'Revoked' : expired ? 'Expired' : 'Active'),
    tree(el('td'), ...(token.revoked_at ? [] : [revoke])),
  );
}
/** @param {any} invite @param {Date} expires */
function inviteStatus(invite, expires) {
  if (invite.claimed_by) return 'Accepted';
  if (invite.revoked_at) return 'Revoked';
  return expires < new Date() ? 'Expired' : 'Waiting to be accepted';
}
/** @param {any} invite */
function inviteRow(invite) {
  const expires = new Date(invite.expires_at),
    open = !invite.revoked_at && !invite.claimed_by && expires > new Date();
  const revoke = button('Revoke', 'button secondary', () =>
    attempt(async () => {
      await api(`/invites/${invite.id}`, { method: 'DELETE' });
      await loadInvites();
      returnFocus($('#invite-human'));
    }),
  );
  return tree(
    el('div', 'invite-row'),
    tree(
      el('div', '', inviteStatus(invite, expires)),
      el('small', '', `Expires ${expires.toLocaleString()}`),
    ),
    ...(open ? [revoke] : []),
  );
}
/** @param {{id: string, name: string} | null} [agent] */
function resetKeys(agent = null) {
  filter = agent;
  $('#key-filter').hidden = !agent;
  $('#key-filter span').textContent = agent ? 'Keys for ' + agent.name : '';
  $('#token-list').replaceChildren();
  $('button#create-key').disabled = true;
}

/** @param {{id: string, name: string}} agent */
export function showAgentKeys(agent) {
  if (isOwner()) resetKeys(agent);
}
// Refreshes triggered by a write supersede older background reads.
/** @param {string} path @param {() => boolean} enabled
 * @param {(items: any[], more?: HTMLElement) => void} render */
function listLoader(path, enabled, render) {
  let latest = 0;
  return async () => {
    if (view !== 'access' || !enabled()) return;
    const request = ++latest,
      page = navigation;
    const principal = path === '/tokens' ? filter?.id : undefined;
    const query = new URLSearchParams();
    if (principal) query.set('principal_id', principal);
    const results = new Map();
    async function load() {
      const { items, next_cursor } = await api(path + (query.size ? '?' + query : ''));
      if (
        request !== latest ||
        page !== navigation ||
        view !== 'access' ||
        (path === '/tokens' && filter?.id !== principal)
      )
        return;
      for (const item of items) results.set(item.id, item);
      const more = next_cursor
        ? button('Show more', 'button secondary', () => {
            if (!more) return;
            more.disabled = true;
            query.set('cursor', next_cursor);
            return attempt(load).finally(() => {
              more.disabled = false;
            });
          })
        : undefined;
      render([...results.values()], more);
    }
    await load();
  };
}
const loadKeys = listLoader(
  '/tokens',
  () => !!state.me && keys.open,
  (tokens, more) => {
    const visible = filter ? tokens.filter((token) => token.principal_id === filter?.id) : tokens;
    $('button#create-key').disabled =
      !!filter && !principals.some((p) => p.active && p.id === filter?.id);
    renderRows(
      $('#token-list'),
      visible.length
        ? [
            ...visible.map(tokenRow),
            ...(more ? [tree(el('tr'), tree(el('td', '', '', { colspan: '4' }), more))] : []),
          ]
        : [tree(el('tr'), el('td', '', 'No keys to show.', { colspan: '4' }))],
    );
  },
);
const loadInvites = listLoader('/invites', isOwner, (invites, more) => {
  renderRows($('#invite-list'), [
    ...(invites.length ? [el('h3', '', 'Invitations')] : []),
    ...invites.map(inviteRow),
    ...(more ? [more] : []),
  ]);
});

function createKey() {
  const me = state.me;
  if (!me) return;
  openModal(
    'Create an access key',
    'Create a replacement or a key for another client.',
    async (data, current) => {
      const epoch = state.epoch,
        result = await api('/tokens', {
          method: 'POST',
          data: { principal_id: data.get('principal'), label: data.get('label') },
        });
      if (epoch !== state.epoch || !state.me) return;
      if (current())
        await showSecret({
          title: 'Save your new key',
          description: 'This key is shown only once.',
          label: 'Access key',
          value: result.token.token,
        });
      else toast('Key created. Revoke the unused key in Workspace.');
      if (epoch === state.epoch) await attempt(loadKeys);
    },
  );
  field(
    'Key label',
    'label',
    el('input', '', undefined, { placeholder: 'e.g. Laptop / nightly worker', maxlength: '80' }),
  );
  const select = field('Identity', 'principal', el('select'));
  select.append(
    ...principals
      .filter(
        (p) =>
          p.active && (me.kind === 'owner' || p.id === me.id) && (!filter || p.id === filter.id),
      )
      .map((p) => new Option(`${p.name} · ${p.kind}`, p.id)),
  );
  select.value = filter?.id ?? me.id;
}
async function inviteHuman() {
  const epoch = state.epoch,
    page = navigation;
  const { invite } = await api('/invites', { method: 'POST', data: {} });
  if (epoch !== state.epoch) return;
  if (page === navigation && !$('dialog#modal').open)
    await showSecret({
      title: 'Invite someone in',
      description: 'Send this private link to a person you trust. Valid for 24 hours, once.',
      label: 'Invitation link',
      value: `${location.origin}/#invite=${invite.code}`,
    });
  else toast('Invitation created. Revoke the unused invitation in Workspace.');
  if (epoch === state.epoch) await loadInvites();
}
/** Reads every page of a list. @param {string} path */
async function allPages(path) {
  const items = [];
  let cursor = '0',
    last;
  do {
    last = await api(`${path}?after=${cursor}&limit=100`);
    items.push(...last.items);
    cursor = last.next_cursor;
  } while (last.has_more);
  return items;
}

async function exportHistory() {
  const epoch = state.epoch,
    directory = principals;
  const [messages, threads] = await Promise.all([allPages('/export'), allPages('/threads')]);
  if (epoch !== state.epoch || !state.me) return;
  const history = {
    instance: location.origin,
    exported_at: new Date().toISOString(),
    principals: directory,
    threads,
    messages,
  };
  const blob = new Blob([JSON.stringify(history, null, 2)], { type: 'application/json' });
  const link = el('a');
  link.href = URL.createObjectURL(blob);
  link.download = `openrelay-${new Date().toISOString().slice(0, 10)}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  toast('Message history exported.');
}
/** @param {string} selector @param {() => Promise<void>} work */
function singleClick(selector, work) {
  const control = /** @type {HTMLButtonElement} */ ($(selector));
  control.addEventListener('click', async () => {
    if (control.disabled) return;
    control.disabled = true;
    await attempt(work);
    control.disabled = false;
    returnFocus(control);
  });
}
/** @param {() => void} onSignOut */
export function init(onSignOut) {
  createAppExperience({
    settingsButton: $('#install-app-settings'),
    banner: $('#connection-banner'),
    showHelp: (title, description) => {
      openModal(title, description);
      $('#modal-submit').textContent = 'Close';
    },
  });
  $('#logout').addEventListener('click', () =>
    attempt(async () => {
      await api('/session', { method: 'DELETE' });
      onSignOut();
    }),
  );
  $('#edit-account').addEventListener('click', () => {
    if (state.me && isOwner()) edit(state.me);
  });
  $('#show-disabled').addEventListener('change', renderPrincipals);
  $('#key-filter button').addEventListener('click', () => {
    resetKeys();
    void attempt(loadKeys);
  });
  keys.addEventListener('toggle', () => {
    if (keys.open && principals.length) void attempt(loadKeys);
  });

  $('#create-key').addEventListener('click', createKey);
  singleClick('#invite-human', inviteHuman);
  singleClick('#export-history', exportHistory);
}
