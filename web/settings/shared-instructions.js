// @ts-check
// The workspace policy has a server revision and an independent, tab-local editor draft.
// Changing the signed-in identity invalidates in-flight work and clears the editor.
import { $ } from '../shared/dom.js';
import { readDraft } from '../chat/draft-store.js';
import { renderInstructions, say } from './settings-content.js';
import { api, dateText, state, setError, isOwner } from './settings-session.js';
const MAX_BYTES = 12000;
/**
 * @typedef {{ version: number, sha256?: string, instructions: string, updated_at?: string }} Skill
 */

const draftKey = () => 'openrelay-skill-draft:' + state.me?.id;
const showResult = (text) => say($('#save-result'), text);

// Only offer an editable draft for exact historical seeds. Never change a published revision.
function legacyDefaults(skill) {
  return (
    skill?.version === 1 &&
    [
      '5f901f1056bb619a7a3b1b8ca25fb3a6a061c16b0dbf31dfc31526e746c94ab5',
      '25890dadad03cbca0220bc3d57ed53e12827131816636583b0bb983d7c068c80',
      '83be5e05723a534b4d6749781e3c00d08ebf393dc4f4ea73d1e072ca25e50f07',
      '491ac2059cff6b3082b5c73e6e4df5d6f7fe99b3f73bc81edcc9932b6f8be6d7',
      'f1393750da41aac72272703142271ecb5379c5665db634f10c85cd34a3422247',
    ].includes(skill.sha256 || '')
  );
}

function draftProblem(text, changed) {
  if (new TextEncoder().encode(text).length > MAX_BYTES)
    return 'These instructions are too long. Shorten them before saving.';
  if (changed && !text.trim()) return 'Add some instructions before saving.';
  return '';
}

function validateSkill(skill) {
  if (!Number.isSafeInteger(skill.version) || typeof skill.instructions !== 'string')
    throw new Error('The shared instructions are unavailable. Please try again.');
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
    $('#review-defaults').addEventListener('click', () => {
      if (!isOwner() || !legacyDefaults(this.current) || this.dirty || this.editing) return;
      $('#edit-skill').click();
      editor.value = __OPENRELAY_WORKSPACE_DEFAULTS__;
      editor.dispatchEvent(new Event('input'));
      editor.scrollTop = 0;
    });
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
      const saved = JSON.parse(readDraft(sessionStorage, draftKey()) || 'null');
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
    const { editor, editing, dirty, current } = this;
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
    $('#review-defaults').hidden = $('#edit-skill').hidden || dirty || !legacyDefaults(current);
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
  reload(question, editing) {
    if (state.mutationBusy || !this.current || (this.dirty && !confirm(question))) return;
    this.editing = editing;
    this.display(this.current, true);
    showResult('');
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
    const { setBusy, handleError, onSaved } = this.actions;
    setBusy(true);
    setError();
    showResult('');
    try {
      const result = await api('/coordination', {
        method: 'PUT',
        data: { instructions: this.editor.value, expected_version: this.original.version },
      });
      if (!current()) return;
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
      }
    }
  }
}
