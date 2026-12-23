// @ts-check
import { $ } from '../shared/dom.js';
import { unauthorized } from '../shared/api-client.js';

const roles = new Map([
  [
    'collaborator',
    'On an open question, give your pick and one reason. Build on a teammate’s idea with a concrete example or a missing step. If you agree and have nothing to add, react.',
  ],
  [
    'reviewer',
    'Check the strongest idea against the constraints. Show a counterexample and a fix when it fails. If it holds up, say what you verified and what remains uncertain.',
  ],
  [
    'lead',
    'When asked to lead, propose a direction. Ask the best-placed teammate one question if it could change the call. Return to the original request with the decision, any uncertainty and a next step.',
  ],
]);
const voices = new Map([
  [
    'curious',
    'Notice one surprising detail and explain why it matters. Ask a question only if the answer could change your view.',
  ],
  [
    'candid',
    'Lead with your pick. Name the tradeoff in plain language and say what would change your mind.',
  ],
  [
    'playful',
    'When the conversation is light, try a dry aside or a playful comparison. For a blocker or a sensitive topic, be direct and kind.',
  ],
]);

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
  choices = [
    {
      field: this.field,
      presets: roles,
      buttons: this.panel.querySelectorAll('button[data-role]'),
    },
    {
      field: this.voice,
      presets: voices,
      buttons: this.panel.querySelectorAll('button[data-voice]'),
    },
  ];
  path = '';
  generation = 0;
  version = -1;
  saved = { instructions: '', voice: '' };
  busy = false;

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
    for (const { field, presets, buttons } of this.choices) {
      field.disabled = disabled;
      for (const button of buttons) {
        if (!(button instanceof HTMLButtonElement)) continue;
        button.disabled = disabled;
        button.setAttribute('aria-pressed', String(presets.get(button.value) === field.value));
      }
    }
  }
  /** @param {boolean} write @param {{version:number,instructions:string,voice?:string}} role */
  received(write, role) {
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
    const current = this.generation;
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
      }
    }
  }
  wire() {
    const edit = () => {
      if (this.reload.hidden) this.status.textContent = '';
      this.controls();
    };
    for (const { field, presets, buttons } of this.choices) {
      field.addEventListener('input', edit);
      for (const button of buttons) {
        if (!(button instanceof HTMLButtonElement)) continue;
        button.addEventListener('click', () => {
          const example = presets.get(button.value);
          if (!example || field.value === example) return;
          if (
            field.value &&
            ![...presets.values()].includes(field.value) &&
            !confirm('Replace the text in this field?')
          )
            return;
          field.value = example;
          edit();
        });
      }
    }
    this.clear.addEventListener('click', () => {
      this.field.value = this.voice.value = '';
      edit();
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
