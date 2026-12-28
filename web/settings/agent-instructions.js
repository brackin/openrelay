// @ts-check
import { $, returnFocus } from '../shared/dom.js';
import { unauthorized } from '../shared/api-client.js';

/** @typedef {{version:number,instructions:string,voice?:string}} Role */

/** @param {Role} role */
function validRole(role) {
  return (
    Number.isSafeInteger(role.version) &&
    role.version >= 0 &&
    typeof role.instructions === 'string' &&
    (role.voice === undefined || typeof role.voice === 'string')
  );
}

// Keep pending requests and unsaved text local to one editor instance.
export class AgentInstructions {
  /** @param {import('../shared/api-client.js').Api} api */
  constructor(api) {
    this.api = api;
    this.wire();
  }
  panel = $('details#agent-instructions');
  field = $('textarea#role-text');
  save = $('button#role-save');
  clear = $('button#role-clear');
  reload = $('button#role-reload');
  status = $('#role-status');
  voice = $('textarea#voice-text');
  path = '';
  generation = 0;
  version = -1;
  saved = { instructions: '', voice: '' };
  busy = false;

  /** Whether closing may go ahead: there is no unsaved text, or the owner discards it. */
  mayClose() {
    return !this.changed() || confirm('Discard your unsaved instructions?');
  }
  changed() {
    return (
      this.saved.instructions !== this.field.value.trim() ||
      this.saved.voice !== this.voice.value.trim()
    );
  }
  controls() {
    const disabled = this.busy || this.version < 0;
    this.save.disabled = disabled || !this.reload.hidden || !this.changed();
    this.clear.disabled = disabled || !(this.field.value || this.voice.value);
    this.field.disabled = this.voice.disabled = disabled;
  }
  /** The server trims both fields and omits an empty voice. @param {Role} role */
  confirmsDraft(role) {
    return (
      role.version === this.version + Number(this.changed()) &&
      role.instructions === this.field.value.trim() &&
      (role.voice ?? '') === this.voice.value.trim()
    );
  }
  /** @param {boolean} write @param {Role} role */
  received(write, role) {
    if (!validRole(role) || (write && !this.confirmsDraft(role)))
      throw new Error(
        'Couldn’t confirm the agent instructions. Check the role and voice and try again.',
      );
    this.version = role.version;
    this.saved = { instructions: role.instructions, voice: role.voice ?? '' };
    this.field.value = this.saved.instructions;
    this.voice.value = this.saved.voice;
    this.reload.hidden = true;
    this.status.textContent = write
      ? this.saved.instructions || this.saved.voice
        ? 'Saved for the next check.'
        : 'Using shared instructions only.'
      : '';
  }
  /** @param {boolean} write @param {import('../shared/api-client.js').ApiError} error */
  failed(write, error) {
    if (unauthorized(error)) return;
    this.reload.hidden = write && error.status !== 409;
    this.status.textContent =
      error.status === 409 ? 'Changed elsewhere. Copy your draft before reloading.' : error.message;
  }
  /** @param {boolean} write */
  async sync(write) {
    if (!this.path || this.busy) return;
    const current = this.generation,
      control = document.activeElement;
    this.busy = true;
    this.controls();
    this.status.textContent = write ? 'Saving…' : 'Loading…';
    try {
      const role = await this.api(
        this.path,
        write
          ? {
              method: 'PUT',
              data: {
                expected_version: this.version,
                instructions: this.field.value,
                voice: this.voice.value,
              },
            }
          : {},
      );
      if (current === this.generation) this.received(write, role);
    } catch (error) {
      if (current === this.generation) this.failed(write, error);
    } finally {
      if (current === this.generation) {
        this.busy = false;
        this.controls();
        returnFocus(control, this.field);
      }
    }
  }
  wire() {
    const edit = () => {
      if (this.reload.hidden) this.status.textContent = '';
      this.controls();
    };
    this.panel.addEventListener('input', edit);
    this.clear.addEventListener('click', () => {
      this.field.value = this.voice.value = '';
      edit();
      this.field.focus();
    });
    this.reload.addEventListener('click', () => {
      if (!this.changed() || confirm('Discard your draft and reload?')) void this.sync(false);
    });
    this.save.addEventListener('click', () => void this.sync(true));
    this.panel.addEventListener('toggle', () => {
      if (!this.panel.open) return;
      this.panel.scrollIntoView({ block: 'start' });
      if (this.version < 0) void this.sync(false);
    });
  }
  /** @param {string | null} id */
  select(id) {
    this.generation++;
    this.path = id ? '/agents/' + encodeURIComponent(id) + '/instructions' : '';
    this.panel.open = false;
    this.busy = false;
    this.reload.hidden = true;
    this.version = -1;
    this.saved = { instructions: '', voice: '' };
    this.field.value = this.voice.value = this.status.textContent = '';
    this.controls();
  }
}
