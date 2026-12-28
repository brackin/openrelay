// @ts-check
// Workspace profiles. The page owns navigation and decides when to reload the directory.
import { profileIcon, createIconPicker, renderRows, tree } from './settings-content.js';
import { openModal, field, closeModal } from '../shared/modal.js';
import { $, el, button } from '../shared/dom.js';
import { api, state, isOwner } from './settings-session.js';
/** @import {Principal} from './settings-session.js' */

/** @param {Pick<Principal,'id'|'name'|'avatar'>} person */
export function personAvatar(person) {
  const avatar = profileIcon(person);
  avatar.classList.add('person-avatar');
  avatar.title = person.name;
  return avatar;
}
/** @param {string | null | undefined} initial @param {HTMLInputElement} nameInput */
function avatarPicker(initial, nameInput) {
  const choices = el('div', 'agent-icon-options'),
    upload = el('input', {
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
export function renderAccount(person) {
  $('#account-name').textContent = $('#settings-name').textContent = person?.name || '';
  for (const id of ['#settings-avatar', '#account-avatar']) {
    $(id).replaceChildren(...(person ? [profileIcon(person)] : []));
  }
}

/** @param {Principal} p @param {() => Promise<void>} saved */
export function editPrincipal(p, saved) {
  openModal('Edit profile', '', async (data, current) => {
    const epoch = state.epoch;
    const { principal } = await api(`/principals/${p.id}`, {
      method: 'PATCH',
      expected: p.revision,
      data: { name: data.get('name'), avatar: avatar() },
    });
    if (epoch !== state.epoch) return;
    if (p.id === state.me?.id) {
      state.me = principal;
      renderAccount(principal);
    }
    if (current()) closeModal();
    await saved();
  });
  const name = field('Name', 'name', el('input'));
  name.value = p.name;
  name.maxLength = 80;
  const avatar = avatarPicker(p.avatar, name);
  $('#modal-submit').textContent = 'Save';
}

/**
 * @typedef {{ start: (id:string)=>void, starting: boolean, edit: (p:Principal)=>void, toggle: (p:Principal)=>void }} Actions
 * @param {Principal} p @param {Actions} actions
 */
function manageControls(p, actions) {
  const controls = tree(
    el('div', 'contact-controls'),
    button('Edit profile', 'button secondary', () => actions.edit(p)),
  );
  if (p.kind !== 'owner')
    controls.append(
      button(p.active ? 'Disable' : 'Enable', 'text-button', () => actions.toggle(p)),
    );
  return tree(el('details', 'contact-options'), el('summary', '', 'Manage'), controls);
}
/** @param {Principal} p @param {Actions} actions */
function principalCard(p, actions) {
  const footer = el('footer');
  if (p.active) {
    const message = button(
      'Send message',
      { class: 'button secondary', 'data-start-thread': p.id },
      () => actions.start(p.id),
    );
    message.disabled = actions.starting;
    footer.append(message);
  }
  if (isOwner()) footer.append(manageControls(p, actions));
  return tree(
    // The Manage controls capture this revision even when a rename was undone.
    el('article', {
      class: 'principal-card',
      'data-person': p.id,
      'data-revision': String(p.revision),
    }),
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
    footer,
  );
}

// Filtering people must never reapply a cached copy of the signed-in profile.
/** @param {Principal[]} principals @param {Actions} actions */
export function renderPeople(principals, actions) {
  const showDisabled = $('input#show-disabled').checked;
  $('.show-disabled').hidden = !principals.some((p) => p.kind === 'human' && !p.active);
  renderRows(
    $('#principal-grid'),
    principals
      .filter((p) => p.kind !== 'agent' && p.id !== state.me?.id && (p.active || showDisabled))
      .map((p) => principalCard(p, actions)),
  );
  $('#no-people').hidden = $('#principal-grid').childElementCount > 0;
}
