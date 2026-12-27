// @ts-check
// The workspace policy has a server revision and an independent, tab-local editor draft.
// Changing the signed-in identity invalidates in-flight work and clears the editor.
import { $, returnFocus } from '../shared/dom.js';
import { renderInstructions, say } from './settings-content.js';
import { api, dateText, state, setError, isOwner } from './settings-session.js';
const MAX_BYTES = 12000;
/**
 * @typedef {{ version: number, instructions: string, updated_at?: string }} Skill
 */

const draftKey = () => 'openrelay-skill-draft:' + state.me?.id;
/** @param {string} text */
const showResult = (text) => say($('#save-result'), text);

/** @param {string} text @param {boolean} changed */
function draftProblem(text, changed) {
  if (new TextEncoder().encode(text).length > MAX_BYTES)
    return 'These instructions are too long. Shorten them before saving.';
  if (changed && !text.trim()) return 'Add some instructions before saving.';
  return '';
}

/** @param {Skill} skill */
function validateSkill(skill) {
  if (
    !Number.isSafeInteger(skill.version) ||
    skill.version < 1 ||
    typeof skill.instructions !== 'string' ||
    !skill.instructions.trim()
  )
    throw new Error('The shared instructions are unavailable. Please try again.');
}

/** Published text is trimmed. An unchanged save returns the original revision.
 * @param {Skill & {created:boolean}} result @param {Skill} original @param {string} draft */
function confirmPublication(result, original, draft) {
  validateSkill(result);
  const changed = draft.trim() !== original.instructions.trim();
  if (
    result.created !== changed ||
    result.version !== original.version + Number(changed) ||
    result.instructions.trim() !== draft.trim()
  )
    throw new Error('Couldn’t confirm the shared instructions. Your draft is unchanged.');
}

export class SharedInstructions {
  /** @type {Skill | null} Latest published instructions. */ current = null;
  /** @type {Skill | null} Revision the draft was based on. */ original = null;
  editing = false;
  editor = $('textarea#skill-instructions');
  /**
   * @param {{setBusy:(busy:boolean)=>void,
   *   handleError:(error:import('../shared/api-client.js').ApiError)=>void,
   *   renderSettingsView:()=>void, onSaved:()=>void}} actions
   */
  constructor(actions) {
    this.actions = actions;
    const { editor } = this;
    $('#edit-skill').addEventListener('click', () => {
      if (isOwner()) this.editing = true;
      location.hash = 'instructions';
      actions.renderSettingsView();
      this.render();
      editor.focus();
    });
    $('#cancel-skill').addEventListener('click', () =>
      this.reload('Discard your unsaved instruction changes?', false),
    );
    $('#load-latest').addEventListener('click', () =>
      this.reload('Replace your unsaved draft with the latest saved version?', this.editing),
    );
    editor.addEventListener('input', () => {
      this.saveDraft();
      this.render();
      showResult('');
    });

    $('#save-skill').addEventListener('click', () => void this.save());
  }

  start() {
    $('#editor-help').textContent = isOwner()
      ? 'Edit here, then save a new version for your agents.'
      : 'Only the owner can update these instructions.';
  }
  reset() {
    this.saveDraft();
    this.current = this.original = null;
    this.editor.value = '';
    this.editing = false;
    $('#skill-preview').replaceChildren();
    showResult('');
  }

  get dirty() {
    return this.editor.value !== (this.original?.instructions ?? '');
  }

  saveDraft() {
    if (!isOwner() || !this.original) return;
    try {
      if (!this.dirty) return sessionStorage.removeItem(draftKey());
      const { version, instructions: original } = this.original;
      sessionStorage.setItem(
        draftKey(),
        JSON.stringify({ instructions: this.editor.value, version, original }),
      );
    } catch {
      // The editor still works when tab storage is unavailable.
    }
  }
  restoreDraft() {
    if (!isOwner()) return;
    try {
      const saved = JSON.parse(sessionStorage.getItem(draftKey()) || 'null');
      if (
        typeof saved?.instructions !== 'string' ||
        typeof saved.original !== 'string' ||
        !Number.isSafeInteger(saved.version) ||
        saved.version < 1
      )
        return;
      this.original = { version: saved.version, instructions: saved.original };
      this.editor.value = saved.instructions;
      this.editing = true;
    } catch {
      /* A damaged local draft must not prevent loading shared instructions. */
    }
  }

  renderDraft() {
    const { editor, dirty, original, current } = this;
    const text = editor.value,
      words = text.match(/\S+/g)?.length ?? 0;
    $('#editor-size').textContent = `${words.toLocaleString()} ${words === 1 ? 'word' : 'words'}`;
    $('#draft-state').textContent = dirty ? 'Unsaved changes' : '';
    const problem = draftProblem(text, dirty);
    say($('#skill-validation'), problem);
    $('#version-conflict').hidden = !current || original?.version === current.version;
    $('#conflict-text').textContent = dirty
      ? 'A newer version is available. Your draft is kept.'
      : 'A newer version is available. Load it to edit the current instructions.';
    return problem;
  }
  render() {
    const { editor, editing } = this;
    const busy = state.mutationBusy;
    const owner = isOwner();
    const problem = this.renderDraft();
    $('button#load-latest').disabled = busy;
    $('button#save-skill').disabled = !this.canSave(problem);
    editor.readOnly = !owner || busy;
    $('button#cancel-skill').disabled = busy;
    $('#skill-editing').hidden = !editing;
    $('#skill-preview').hidden = editing;
    $('#edit-skill').hidden = !owner || editing;
  }
  /** @param {Skill} skill */
  display(skill, replace = false) {
    if (!replace && this.current === skill) return;
    validateSkill(skill);
    if (this.current && skill.version < this.current.version) return;
    this.current = skill;
    $('#skill-version').textContent = `Version ${skill.version}`;
    $('#skill-updated').textContent = skill.updated_at
      ? `Updated ${dateText(skill.updated_at)}`
      : 'Current version';

    if (!this.original || replace) {
      this.original = skill;
      this.editor.value = skill.instructions;
      if (replace) this.saveDraft();
      else this.restoreDraft();
    }
    renderInstructions($('#skill-preview'), skill.instructions);
    this.render();
  }

  async latest() {
    const known = this.current;
    if (known && (await api('/coordination/version')).version === known.version) return known;
    return api('/coordination');
  }
  /** @param {string} question @param {boolean} editing */
  reload(question, editing) {
    if (state.mutationBusy || !this.current || (this.dirty && !confirm(question))) return;
    this.editing = editing;
    this.display(this.current, true);
    showResult('');
    if (editing) this.editor.focus();
    else $('#edit-skill').focus();
  }
  /** After a version conflict, shows the latest version and keeps the draft. @param {() => boolean} current */
  async showLatestAfterConflict(current) {
    try {
      const latest = await api('/coordination');
      if (current()) this.display(latest);
    } catch (latestError) {
      if (current()) this.actions.handleError(latestError);
    }
    if (current())
      showResult(
        'Another version was saved first. Your draft is unchanged. Load the latest version before saving again.',
      );
  }

  canSave(problem = draftProblem(this.editor.value, this.dirty)) {
    return isOwner() && !state.mutationBusy && this.dirty && !problem;
  }
  async save() {
    if (!this.original || !this.canSave()) return;
    const epoch = state.epoch;
    const current = () => state.epoch === epoch;
    const { setBusy, handleError, onSaved } = this.actions,
      control = document.activeElement;
    setBusy(true);
    setError();
    showResult('');
    const original = this.original,
      instructions = this.editor.value;
    try {
      const result = await api('/coordination', {
        method: 'PUT',
        data: { instructions, expected_version: original.version },
      });
      if (!current()) return;
      confirmPublication(result, original, instructions);
      this.editing = false;
      this.display(result, true);
      showResult(
        result.created
          ? `Version ${result.version} saved. Agents load it when they next refresh their instructions.`
          : `Version ${result.version} is already current.`,
      );
    } catch (error) {
      if (!current()) return;
      if (error.status === 409 && error.code === 'coordination_conflict')
        await this.showLatestAfterConflict(current);
      else handleError(error);
    } finally {
      if (current()) {
        setBusy(false);
        onSaved();
        returnFocus(control, $('#edit-skill'));
      }
    }
  }
}
