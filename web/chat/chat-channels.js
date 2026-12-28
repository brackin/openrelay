// @ts-check
// One dialog for a channel's membership and owner actions. The server checks
// the name and last message seen here before deleting a channel.
/** @import { Chat } from './chat-state.js' */
/** @import { Thread } from '../types.js' */
/** @typedef {'create'|'details'|'rename'|'add'|'delete'} Mode */
import { $, el } from '../shared/dom.js';
import {
  avatar,
  currentMembers,
  members,
  absorbPeople,
  absorbThread,
  plural,
  threadMetadataPath,
} from './chat-people.js';
import { forgetConversation, renderCurrentChannel } from './chat-navigation.js';
import { renderSidebar } from './chat-sidebar.js';
import { refresh } from './chat-sync.js';
import { customChannel } from './chat-state.js';

const labels = {
  create: 'Create channel',
  details: 'Done',
  rename: 'Rename channel',
  add: 'Add members',
  delete: 'Delete channel',
};
const audience = 'Everyone in this workspace can read the channel. Agents need an invite.';

/** @param {Mode} mode @param {Thread|null} channel */
function description(mode, channel) {
  if (mode === 'create') return 'You’re included. ' + audience;
  if (mode === 'add') return 'New members can read the full channel history.';
  if (mode === 'rename') return 'Existing links will still work for everyone.';
  if (mode === 'details') return audience;
  const count = channel?.message_count ?? 0;
  const history = count ? ' and ' + plural(count, 'message', 'messages') : '';
  return `This permanently deletes the channel${history} for everyone. Linked tasks stay in Tasks. This can’t be undone.`;
}

/** @param {Chat} chat @param {Thread | null} channel */
function availablePeople({ state }, channel) {
  const existing = new Set(members(channel).map((p) => p.id));
  return [...state.people.values()].filter(
    (p) => p.active !== 0 && p.active !== false && p.id !== state.me?.id && !existing.has(p.id),
  );
}

/** @param {Chat} chat @param {Thread} thread @param {boolean} created */
function applyChannel(chat, thread, created) {
  const { state } = chat;
  absorbThread(state, thread);
  state.customChannels.set(thread.id, thread);
  if (created) void chat.actions.selectConversation(thread.id);
  else if (state.selected === thread.id) renderCurrentChannel(chat);
  renderSidebar(chat);
}

/** @param {Thread['members']} people @param {string[]} invited */
function checkInvites(people, invited) {
  if (
    !Array.isArray(people) ||
    !people.every((person) => person?.id && typeof person.name === 'string') ||
    !invited.every((id) => people.some((person) => person.id === id))
  )
    throw new Error('Couldn’t confirm the channel members. Check the list and try again.');
}

/** @param {{thread?:Thread, replayed?:boolean}} result @param {{title:string, members:string[]}} data */
function createdChannel({ thread, replayed }, data) {
  // A replay can refer to a channel renamed since the first attempt.
  if (
    !thread ||
    !customChannel(thread.id) ||
    thread.kind !== 'group' ||
    !thread.title ||
    (!replayed && thread.title !== data.title)
  )
    throw new Error('Couldn’t confirm the new channel. Try again with the same name and members.');
  checkInvites(thread.members, data.members);
  return thread;
}

// The dialog owns the pending edit. Only confirmed changes go into chat state.
class ChannelDialog {
  dialog = $('dialog#channel-dialog');
  form = $('form#channel-form');
  name = $('input#channel-name');
  search = $('input#channel-search');
  list = $('#channel-people');
  cancel = $('button#channel-cancel');
  submit = $('button#channel-submit');
  close = $('button#channel-close');
  /** @type {Mode} */
  mode = 'details';
  /** @type {Thread|null} */
  channel = null;
  busy = false;
  request = 0;
  createBody = '';
  createKey = '';
  /** @type {Set<string>} */
  chosen = new Set();

  /** @param {Chat} chat */
  constructor(chat) {
    this.chat = chat;
  }
  get owner() {
    return this.chat.state.me?.kind === 'owner';
  }
  get naming() {
    return this.mode === 'create' || this.mode === 'rename';
  }
  get canSave() {
    if (this.busy || !this.owner) return false;
    if (this.mode === 'add') return this.chosen.size > 0;
    if (!this.naming) return this.mode === 'delete';
    const title = this.name.value.trim();
    return Boolean(title) && title !== this.channel?.title;
  }

  update() {
    const { mode, busy, chosen, list, submit } = this;
    const count = members(this.channel).length + (mode === 'create' ? 1 : 0);
    const total = count + chosen.size;
    $('#channel-count').textContent = mode === 'details' ? String(count) : `${total} / 32`;
    for (const input of list.querySelectorAll('input'))
      input.disabled = busy || (!input.checked && total >= 32);
    this.close.disabled = this.cancel.disabled = busy;
    this.name.disabled = busy || !this.naming;
    submit.disabled = !this.canSave;
    submit.textContent = busy ? 'Saving…' : labels[mode];
  }

  filter() {
    const { search, list } = this;
    const term = search.value.trim().toLowerCase();
    for (const row of list.querySelectorAll('.channel-person'))
      row.toggleAttribute('hidden', !row.textContent?.toLowerCase().includes(term));
    $('#channel-empty').hidden = Boolean(list.querySelector('.channel-person:not([hidden])'));
  }

  /** @param {import('../types.js').Person} person */
  role(person) {
    if (person.id === this.chat.state.me?.id) return 'You';
    return person.kind === 'agent' ? 'Agent' : 'Person';
  }
  renderRoster() {
    const { list, search, channel, mode, chosen, chat } = this,
      { state } = chat;
    const current = currentMembers(state, channel),
      picking = mode !== 'details';
    const available = availablePeople(chat, channel);
    const people = picking ? available : current;
    people.sort((a, b) => a.name.localeCompare(b.name));
    $('#channel-roster-label').textContent = picking ? 'Invite people and agents' : 'Members';
    $('#channel-roster').hidden = picking && !people.length;
    $('#channel-add').hidden = current.length >= 32 || !available.length;
    search.hidden = people.length <= 6;
    for (const person of people) {
      const row = el(picking ? 'label' : 'div', 'channel-person');
      row.append(
        avatar(state, person.name, person.id),
        el('span', 'channel-person-name', person.name),
        el('span', 'channel-kind', this.role(person)),
      );
      if (picking) {
        const box = el('input', { type: 'checkbox', value: person.id });
        box.addEventListener('change', () => {
          if (box.checked) chosen.add(person.id);
          else chosen.delete(person.id);
          this.update();
        });
        row.append(box);
      }
      list.append(row);
    }
    this.filter();
  }

  heading() {
    if (this.mode === 'details') return '# ' + this.channel?.title;
    if (this.mode === 'delete') return `Delete #${this.channel?.title}?`;
    return labels[this.mode];
  }

  /** @param {Mode} next */
  show(next) {
    this.mode = next;
    const { channel, name, submit, cancel, dialog } = this;
    const details = next === 'details',
      deleting = next === 'delete';
    dialog.dataset.channel = channel ? channel.id : '';
    this.form.reset();
    this.chosen.clear();
    this.list.replaceChildren();
    $('#channel-error').hidden = true;
    $('#channel-heading').textContent = this.heading();
    $('#channel-name-field').hidden = !this.naming;
    if (next === 'rename') name.value = channel?.title ?? '';
    $('#channel-roster').hidden = deleting || next === 'rename';
    if (!$('#channel-roster').hidden) this.renderRoster();
    $('#channel-note').textContent = description(next, channel);
    $('#channel-actions').hidden = !details || !this.owner;
    cancel.textContent = details ? 'Done' : 'Cancel';
    submit.hidden = details;
    submit.classList.toggle('channel-danger', deleting);
    this.update();
    if (!dialog.open) dialog.showModal();
    $('.channel-body').scrollTop = 0;
    this.focus();
  }

  focus() {
    if (this.naming) {
      this.name.focus();
      this.name.select();
    } else if (this.mode === 'add')
      (this.search.hidden ? this.list.querySelector('input') : this.search)?.focus();
    else this.cancel.focus();
  }

  /** @param {string} message */
  showError(message) {
    const error = $('#channel-error');
    error.textContent = message;
    error.hidden = false;
    error.scrollIntoView({ block: 'nearest' });
  }

  async details(notice = '') {
    const { chat } = this,
      { state, api } = chat;
    const id = state.selected,
      epoch = state.epoch,
      token = ++this.request;
    if (!id || !state.customChannels.has(id)) return;
    const current = () => token === this.request && epoch === state.epoch && state.selected === id;
    try {
      const response = await api(threadMetadataPath(id));
      if (!current()) return;
      this.channel = response.thread;
      absorbPeople(state, members(this.channel));
      this.show('details');
      if (notice) this.showError(notice);
    } catch (error) {
      if (!current()) return;
      this.dialog.close();
      if (error.status === 404) forgetConversation(chat, id);
      else chat.actions.handleError(error);
    }
  }

  /** @param {{title:string, members:string[]}} data */
  async create(data) {
    // Retrying a lost response must open the original channel.
    const body = JSON.stringify(data);
    if (this.createBody !== body) {
      this.createBody = body;
      this.createKey = crypto.randomUUID();
    }
    const result = await this.chat.api('/channels', { method: 'POST', data, key: this.createKey });
    return createdChannel(result, data);
  }

  /** @returns {Promise<Thread|null>} */
  async save() {
    const { mode, channel, chosen, name } = this,
      { api } = this.chat;
    const title = name.value.trim(),
      invited = [...chosen].sort();
    if (mode === 'create') return this.create({ title, members: invited });
    if (!channel) throw new Error('Open the channel again.');
    const path = '/threads/' + encodeURIComponent(channel.id);
    if (mode === 'rename') {
      const result = await api(path, {
        method: 'PATCH',
        data: { title, expected_title: channel.title },
      });
      if (result.thread?.id !== channel.id || result.thread.title !== title)
        throw new Error('Couldn’t confirm the new channel name. Check the name and try again.');
      return { ...channel, ...result.thread };
    }
    if (mode === 'add') {
      const result = await api(path + '/members', { method: 'POST', data: { members: invited } });
      checkInvites(result.members, invited);
      return { ...channel, members: result.members };
    }

    if (mode !== 'delete') throw new Error('Choose a channel action.');
    return this.remove(channel);
  }

  /** @param {Thread} channel */
  async remove(channel) {
    const { api } = this.chat;
    const data = {
      title: channel.title,
      revision: channel.revision ?? 0,
      last_message_seq: channel.last_message_seq ?? null,
    };
    const result = await api('/channels/' + encodeURIComponent(channel.id), {
      method: 'DELETE',
      data,
    });
    if (result.deleted !== true)
      throw new Error('Couldn’t confirm deletion. Check the channel before trying again.');
    return null;
  }

  /** @param {any} error */
  failed(error) {
    const { channel, chat } = this;
    if (error.status === 404 && channel && this.mode === 'delete') {
      this.dialog.close();
      forgetConversation(chat, channel.id);
    } else if (this.mode === 'delete' && error.status === 409) {
      this.busy = false;
      this.submit.disabled = true;
      void this.details(error.message);
      void refresh(chat, true);
    } else if (error.status === 401) chat.actions.handleError(error);
    else this.showError(error.message);
  }

  /** @param {string} id @param {()=>boolean} current */
  async reviewRename(id, current) {
    try {
      const result = await this.chat.api(threadMetadataPath(id));
      if (!current()) return;
      this.channel = result.thread;
      this.showError(
        `This channel is now “${result.thread.title}”. Review your proposed name and save again.`,
      );
    } catch (error) {
      if (current()) this.failed(error);
    }
  }

  /** @param {Thread|null} thread @param {Thread|null} channel @param {Mode} mode */
  confirm(thread, channel, mode) {
    const { chat } = this;
    chat.state.channelVersion++;
    this.dialog.close();
    if (thread) applyChannel(chat, thread, mode === 'create');
    else if (channel) {
      forgetConversation(chat, channel.id);
      $('#thread-title').focus({ preventScroll: true });
    }
    void refresh(chat, true);
  }
  async commit() {
    if (!this.canSave) return;
    const { chat, channel, mode } = this,
      { state } = chat;
    const epoch = state.epoch,
      token = ++this.request;
    const current = () => epoch === state.epoch && token === this.request;
    this.busy = true;
    this.update();
    $('#channel-error').hidden = true;
    try {
      const thread = await this.save();
      if (!current()) return;
      this.confirm(thread, channel, mode);
    } catch (error) {
      if (!current()) return;
      if (mode === 'rename' && channel && error.code === 'version_conflict')
        await this.reviewRename(channel.id, current);
      else this.failed(error);
    } finally {
      if (current()) {
        this.busy = false;
        this.update();
      }
    }
  }

  reset() {
    if (this.dialog.open) return;
    this.request++;
    this.busy = false;
    this.channel = null;
    delete this.dialog.dataset.channel;
    this.createBody = this.createKey = '';
    this.chosen.clear();
    this.form.reset();
    this.list.replaceChildren();
    $('#channel-error').textContent = '';
    $('#channel-heading').textContent = '';
    $('#channel-note').textContent = '';
  }
}

/** @param {Chat} chat */
export function wireChannels(chat) {
  const editor = new ChannelDialog(chat);
  const { dialog, form, name, search, cancel, close } = editor;
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void editor.commit();
  });
  $('#new-channel').addEventListener('click', () => {
    if (editor.owner) {
      editor.reset();
      editor.show('create');
    }
  });
  $('#channel-options').addEventListener('click', () => void editor.details());
  for (const mode of /** @type {const} */ (['add', 'rename', 'delete']))
    $('#channel-' + mode).addEventListener('click', () => editor.show(mode));
  name.addEventListener('input', () => editor.update());
  search.addEventListener('input', () => editor.filter());
  search.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') event.preventDefault();
  });
  cancel.addEventListener('click', () => {
    if (editor.channel && editor.mode !== 'details') editor.show('details');
    else dialog.close();
  });
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', (event) => {
    if (editor.busy) event.preventDefault();
  });
  dialog.addEventListener('close', () => editor.reset());
}
