// @ts-check
// Settings → Workspace (/agents.html#access): people and their invitations, device keys, history
// export, account and browser notifications; also the owner's connection diagnostics (#receiving).
import { createAppExperience } from './pwa.js';
import { profileIcon, createIconPicker, tree } from './settings-content.js';
import { createReceivingPage } from './receiving-status.js';
import { toast, openModal, field, closeModal, showSecret } from './modal.js';
import { $, el, button } from './dom.js';
import { unauthorized } from './api-client.js';

/**
 * @typedef {{ id: string, name: string, kind: 'owner' | 'human' | 'agent', active: number, avatar?: string | null, description?: string }} Principal
 * @param {{ api: import('./api-client.js').Api, onSignOut: () => void }} options
 */
export function createAccess({ api, onSignOut }) {
  /** @type {{ me: Principal | null, principals: Principal[], view: string | null, epoch: number, navigation: number, startingThread: boolean, refreshing: boolean }} */
  const state = {
    me: null,
    principals: [],
    view: null,
    epoch: 0,
    navigation: 0,
    startingThread: false,
    refreshing: false,
  };
  /** @type {{ id: string, name: string } | null} */ let filter = null;
  const keys = $('details#access-keys');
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
  /** Runs an action and reports a failure in a toast. @param {() => Promise<unknown>} work */
  async function attempt(work) {
    const navigation = state.navigation;
    try {
      await work();
    } catch (error) {
      if (navigation === state.navigation && !unauthorized(error)) toast(error.message);
    }
  }
  function personAvatar(person) {
    const avatar = profileIcon(person);
    avatar.classList.add('person-avatar');
    avatar.title = person.name;
    return avatar;
  }
  async function refresh() {
    if (!state.me || state.view !== 'access' || state.refreshing || document.hidden) return;
    const navigation = state.navigation;
    state.refreshing = true;
    await attempt(async () => {
      const directory = await api('/principals');
      if (navigation !== state.navigation) return;
      state.principals = directory.items;
      renderPrincipals();
      await Promise.all([loadInvites(), loadKeys()]);
    });
    if (navigation === state.navigation) state.refreshing = false;
  }
  const receivingPage = createReceivingPage({
    root: $('#receiving'),
    api,
    avatar: personAvatar,
    openWake: (agent) => {
      location.hash = 'wake-agent=' + encodeURIComponent(agent.id);
    },
    openConversation: async (agent) => {
      const pending = agent.oldest_pending;
      if (!pending?.thread_id) {
        toast('No pending conversation for this agent.');
        return;
      }
      const target = new URLSearchParams({ thread: pending.thread_id });
      if (pending.id) target.set('topic', pending.topic_root_id || pending.id);
      location.assign('/#' + target);
    },
  });
  createAppExperience({
    installButton: $('#install-app'),
    settingsButton: $('#install-app-settings'),
    banner: $('#connection-banner'),
    showHelp: (title, description) => {
      openModal(title, description);
      $('#modal-submit').textContent = 'Close';
    },
    onPush: async () => {},
    onResume: refresh,
  });
  // Keep the existing access and diagnostics URLs for saved links.
  /** @param {string} view */
  function show(view) {
    if (view === state.view) return;
    if (state.view === 'access') closeModal();
    state.view = view;
    state.navigation++;
    state.refreshing = false;
    if (view === 'access') {
      void refresh();
      if (filter) {
        keys.open = true;
        keys.querySelector('summary')?.focus();
        keys.scrollIntoView({ block: 'start' });
      }
    } else {
      resetKeys();
      keys.open = false;
      state.principals = [];
    }
    if (view === 'receiving') receivingPage.start();
    else receivingPage.stop();
  }
  $('#logout').addEventListener('click', () =>
    attempt(async () => {
      await api('/session', { method: 'DELETE' });
      onSignOut();
    }),
  );
  /** @param {boolean} disabled */
  function disableMessaging(disabled) {
    for (const node of /** @type {NodeListOf<HTMLButtonElement>} */ (
      document.querySelectorAll('[data-start-thread]')
    ))
      node.disabled = disabled;
  }
  /** Opens a direct conversation. Signing out or leaving Workspace before it starts cancels the redirect. @param {string} id */
  async function startThread(id) {
    if (!state.me || state.startingThread) return;
    const { navigation, epoch } = state;
    state.startingThread = true;
    disableMessaging(true);
    await attempt(async () => {
      const result = await api('/threads', {
        method: 'POST',
        data: { kind: 'direct', members: [id] },
      });
      if (navigation === state.navigation)
        location.assign('/#thread=' + encodeURIComponent(result.thread.id));
    });
    if (epoch === state.epoch) {
      state.startingThread = false;
      disableMessaging(false);
    }
  }
  /** @param {string | null | undefined} initial @param {HTMLInputElement} nameInput */
  function avatarPicker(initial, nameInput) {
    const choices = el('div', 'agent-icon-options'),
      upload = el('input', '', undefined, {
        type: 'file',
        accept: 'image/png,image/jpeg,image/webp',
      });
    upload.hidden = true;
    $('#modal-fields').append(
      tree(
        el('fieldset', 'profile-icons'),
        el('legend', '', 'Profile icon'),
        choices,
        button('Upload icon', 'button secondary', () => upload.click()),
        upload,
      ),
    );
    const picker = createIconPicker({
      container: choices,
      upload,
      name: nameInput,
      onError: (message) => {
        $('#modal-error').textContent = message;
      },
    });
    picker.set(initial);
    return () => picker.value;
  }
  /** @param {Principal | null} person */
  function renderAccount(person) {
    $('#account-name').textContent = $('#settings-name').textContent = person?.name || '';
    for (const id of ['#settings-avatar', '#account-avatar']) {
      $(id).replaceChildren(...(person ? [profileIcon(person)] : []));
    }
  }
  /** @param {Principal} p */
  function editPrincipal(p) {
    openModal('Edit profile', '', async (data, current) => {
      const epoch = state.epoch;
      const { principal } = await api(`/principals/${p.id}`, {
        method: 'PATCH',
        data: { name: data.get('name'), avatar: avatar() },
      });
      if (epoch !== state.epoch) return;
      if (p.id === state.me?.id) {
        state.me = principal;
        renderAccount(principal);
      }
      if (current()) closeModal();
      await refresh();
    });
    const name = field('Name', 'name', el('input'));
    name.value = p.name;
    name.maxLength = 80;
    const avatar = avatarPicker(p.avatar, name);
    $('#modal-submit').textContent = 'Save';
  }
  $('#edit-account').addEventListener('click', () => {
    if (state.me?.kind === 'owner') editPrincipal(state.me);
  });
  $('#show-disabled').addEventListener('change', renderPrincipals);
  /** @param {Principal} p */
  function messageButton(p) {
    const message = button(
      'Send message',
      'button secondary',
      () => {
        void startThread(p.id);
      },
      { 'data-start-thread': p.id },
    );
    message.disabled = state.startingThread;
    return message;
  }
  /** The owner's Edit profile and, for other people, Disable or Enable. @param {Principal} p */
  function manageControls(p) {
    const controls = tree(
      el('div', 'contact-controls'),
      button('Edit profile', 'button secondary', () => editPrincipal(p)),
    );
    if (p.kind !== 'owner')
      controls.append(
        button(p.active ? 'Disable' : 'Enable', 'text-button', async () => {
          if (p.active && !confirm(`Disable ${p.name} and revoke its access keys?`)) return;
          await attempt(async () => {
            await api(`/principals/${p.id}`, { method: 'PATCH', data: { active: !p.active } });
            await refresh();
          });
        }),
      );
    return tree(el('details', 'contact-options'), el('summary', '', 'Manage'), controls);
  }
  /** @param {Principal} p @param {boolean} owner */
  function principalCard(p, owner) {
    const footer = el('footer');
    if (p.active) footer.append(messageButton(p));
    if (owner) footer.append(manageControls(p));
    return tree(
      el('article', 'principal-card'),
      tree(
        el('div', 'principal-top'),
        personAvatar(p),
        el(
          'span',
          `badge${p.active ? '' : ' off'}`,
          p.active ? (p.kind === 'owner' ? 'Owner' : 'Contact') : 'Disabled',
        ),
      ),
      el('h2', '', p.name),
      el('p', '', p.description || ''),
      el('small', 'principal-kind', 'Contact'),
      footer,
    );
  }
  // People other than the signed-in person; agents are managed in Settings.
  function renderPrincipals() {
    const me = /** @type {Principal} */ (state.me),
      showDisabled = $('input#show-disabled').checked;
    $('.show-disabled').hidden = !state.principals.some((p) => p.kind === 'human' && !p.active);
    const profile = state.principals.find((p) => p.id === me.id);
    if (profile) {
      state.me = profile;
      renderAccount(profile);
    }
    $('#principal-grid').replaceChildren(
      ...state.principals
        .filter((p) => p.kind !== 'agent' && p.id !== me.id && (p.active || showDisabled))
        .map((p) => principalCard(p, me.kind === 'owner')),
    );
    $('#no-people').hidden = $('#principal-grid').childElementCount > 0;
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
  $('#key-filter button').addEventListener('click', () => {
    resetKeys();
    void attempt(loadKeys);
  });
  keys.addEventListener('toggle', () => {
    if (keys.open && state.principals.length) void attempt(loadKeys);
  });
  // Refreshes triggered by a write supersede older background reads.
  /** @param {string} path @param {() => boolean} enabled @param {(items: any[]) => void} render */
  function listLoader(path, enabled, render) {
    let latest = 0;
    return async () => {
      if (state.view !== 'access' || !enabled()) return;
      const request = ++latest,
        navigation = state.navigation;
      const { items } = await api(path);
      if (request === latest && navigation === state.navigation) render(items);
    };
  }
  const loadKeys = listLoader(
    '/tokens',
    () => !!state.me && keys.open,
    (tokens) => {
      const visible = filter ? tokens.filter((token) => token.principal_id === filter?.id) : tokens;
      $('button#create-key').disabled =
        !!filter && !state.principals.some((p) => p.active && p.id === filter?.id);
      $('#token-list').replaceChildren(...visible.map(tokenRow));
      if (!visible.length)
        $('#token-list').append(tree(el('tr'), el('td', '', 'No keys to show.', { colspan: '4' })));
    },
  );
  const loadInvites = listLoader(
    '/invites',
    () => state.me?.kind === 'owner',
    (invites) => {
      $('#invite-list').replaceChildren(
        ...(invites.length ? [el('h3', '', 'Invitations')] : []),
        ...invites.map(inviteRow),
      );
    },
  );
  $('#create-key').addEventListener('click', () => {
    const me = /** @type {Principal} */ (state.me);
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
          await showSecret('Save your new key', 'This key is shown only once.', result.token.token);
        else toast('Key created. Revoke the unused key in Workspace.');
        if (epoch === state.epoch) await attempt(loadKeys);
      },
    );
    field(
      'Key label',
      'label',
      el('input', '', undefined, { placeholder: 'e.g. Laptop / nightly worker', maxlength: '120' }),
    );
    const select = field('Identity', 'principal', el('select'));
    select.append(
      ...state.principals
        .filter(
          (p) =>
            p.active && (me.kind === 'owner' || p.id === me.id) && (!filter || p.id === filter.id),
        )
        .map((p) => new Option(`${p.name} · ${p.kind}`, p.id)),
    );
    select.value = filter?.id ?? me.id;
  });
  /** @param {string} selector @param {() => Promise<void>} work */
  function singleClick(selector, work) {
    const control = /** @type {HTMLButtonElement} */ ($(selector));
    control.addEventListener('click', async () => {
      if (control.disabled) return;
      control.disabled = true;
      await attempt(work);
      control.disabled = false;
    });
  }
  singleClick('#invite-human', async () => {
    const { epoch, navigation } = state;
    const { invite } = await api('/invites', { method: 'POST', data: {} });
    if (epoch !== state.epoch) return;
    if (navigation === state.navigation && !$('dialog#modal').open)
      await showSecret(
        'Invite someone in',
        'Send this private link to a person you trust. Valid for 24 hours, once.',
        `${location.origin}/#invite=${invite.code}`,
      );
    else toast('Invitation created. Revoke the unused invitation in Workspace.');
    if (epoch === state.epoch) await loadInvites();
  });
  singleClick('#export-history', async () => {
    const { epoch, principals } = state,
      [messages, threads] = await Promise.all([allPages('/export'), allPages('/threads')]);
    if (epoch !== state.epoch || !state.me) return;
    const history = {
      instance: location.origin,
      exported_at: new Date().toISOString(),
      principals,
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
  });
  /** @param {Principal | null} me */
  function setIdentity(me) {
    state.epoch++;
    state.navigation++;
    state.me = me;
    state.principals = [];
    state.view = null;
    resetKeys();
    keys.open = false;
    state.refreshing = false;
    state.startingThread = false;
    receivingPage.reset();
    closeModal();
    for (const id of ['invite-list', 'principal-grid']) $('#' + id).replaceChildren();
    renderAccount(me);
    for (const node of /** @type {NodeListOf<HTMLElement>} */ (
      document.querySelectorAll('.owner-only')
    ))
      node.hidden = me?.kind !== 'owner';
    $('#logout').hidden = !me;
  }
  function resume() {
    receivingPage.availabilityChanged();
    void refresh();
  }
  document.addEventListener('visibilitychange', resume);
  window.addEventListener('online', resume);
  window.addEventListener('offline', () => receivingPage.availabilityChanged());
  setInterval(refresh, 30000);
  return {
    setIdentity,
    show,
    /** @param {{id: string, name: string}} agent */
    showAgentKeys(agent) {
      if (state.me?.kind === 'owner') resetKeys(agent);
    },
  };
}
