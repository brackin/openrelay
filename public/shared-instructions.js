// @ts-check
// The workspace policy has a server revision and an independent, tab-local editor draft.
// Changing the signed-in identity invalidates in-flight work and clears the editor.
import { $ } from './dom.js';
import { readDraft } from './draft-store.js';
import { renderInstructions, say } from './settings-content.js';

const MAX_BYTES = 12000;
/**
 * @typedef {{ version: number, sha256?: string, instructions: string, updated_at?: string }} Skill
 */
/**
 * @param {{api: import('./api-client.js').Api, dateText:(date:string)=>string,
 *   setBusy:(busy:boolean)=>void, clearError:()=>void,
 *   handleError:(error:import('./api-client.js').ApiError)=>void,
 *   renderSettingsView:()=>void, onSaved:()=>void}} options
 */
export function createSharedInstructions({
  api,
  dateText,
  setBusy,
  clearError,
  handleError,
  renderSettingsView,
  onSaved,
}) {
  /** @type {{me: {id:string,kind:string} | null, current: Skill | null,
   *   editorVersion: number | null, editorOriginal: string, editing: boolean, mutationBusy:boolean}} */
  const state = {
    me: null,
    current: null,
    editorVersion: null,
    editorOriginal: '',
    editing: false,
    mutationBusy: false,
  };
  const isOwner = () => state.me?.kind === 'owner';
  const editor = $('textarea#skill-instructions');
  const dirty = () => editor.value !== state.editorOriginal;
  /** @param {string} text */
  const byteLength = (text) => new TextEncoder().encode(text).length;
  const draftKey = () => 'openrelay-skill-draft:' + state.me?.id;
  function saveEditorDraft() {
    if (!isOwner() || state.editorVersion === null) return;
    try {
      if (dirty())
        sessionStorage.setItem(
          draftKey(),
          JSON.stringify({
            instructions: editor.value,
            version: state.editorVersion,
            original: state.editorOriginal,
          }),
        );
      else sessionStorage.removeItem(draftKey());
    } catch {
      /* Keep editing in this page if browser storage is unavailable. */
    }
  }
  function restoreEditorDraft() {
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
      state.editorVersion = saved.version;
      state.editorOriginal = saved.original;
      editor.value = saved.instructions;
      state.editing = true;
    } catch {
      /* A damaged local draft must not prevent loading shared instructions. */
    }
  }
  // Shared instructions: preview, editor, draft and version conflicts.
  /** Why the draft can't be saved, or ''. @param {string} text @param {boolean} changed */
  function draftProblem(text, changed) {
    if (byteLength(text) > MAX_BYTES)
      return 'These instructions are too long. Shorten them before saving.';
    if (changed && !text.trim()) return 'Add some instructions before saving.';
    return '';
  }
  /** Shows the word count, unsaved state and any problem; returns the problem. @param {boolean} changed */
  function renderDraftStatus(changed) {
    const text = editor.value,
      words = text.match(/\S+/g)?.length ?? 0;
    $('#editor-size').textContent = `${words.toLocaleString()} ${words === 1 ? 'word' : 'words'}`;
    $('#draft-state').textContent = changed ? 'Unsaved changes' : '';
    const problem = draftProblem(text, changed);
    say($('#skill-validation'), problem);
    return problem;
  }
  /** @param {boolean} changed @param {boolean} busy */
  function renderVersionConflict(changed, busy) {
    $('#version-conflict').hidden = !state.current || state.editorVersion === state.current.version;
    $('#conflict-text').textContent = changed
      ? 'A newer version is available. Your draft is kept.'
      : 'A newer version is available. Load it to edit the current instructions.';
    $('button#load-latest').disabled = busy;
  }
  function editorState() {
    const changed = dirty(),
      owner = isOwner(),
      busy = state.mutationBusy;
    const problem = renderDraftStatus(changed);
    $('button#save-skill').disabled = !owner || busy || !changed || problem !== '';
    editor.readOnly = !owner || busy;
    renderVersionConflict(changed, busy);
    $('button#cancel-skill').disabled = busy;
    $('#skill-editing').hidden = !state.editing;
    $('#skill-preview').hidden = state.editing;
    $('#edit-skill').hidden = !owner || state.editing;
    $('#review-defaults').hidden = !owner || state.editing || changed || !legacyDefaults();
  }
  /**
   * Puts a saved version in the editor when it is empty or being replaced. Replacing records the
   * editor's state; a first load restores a draft kept in this browser tab.
   * @param {Skill} skill @param {boolean} replaceEditor
   */
  function loadEditor(skill, replaceEditor) {
    if (state.editorVersion !== null && !replaceEditor) return;
    state.editorVersion = skill.version;
    state.editorOriginal = skill.instructions;
    editor.value = skill.instructions;
    if (replaceEditor) saveEditorDraft();
    else restoreEditorDraft();
  }
  /** @param {Skill} skill */
  function applySkill(skill, { replaceEditor = false } = {}) {
    if (!Number.isSafeInteger(skill.version) || typeof skill.instructions !== 'string')
      throw new Error('The shared instructions are unavailable. Please try again.');
    if (state.current && skill.version < state.current.version) return;
    state.current = skill;
    $('#skill-version').textContent = `Version ${skill.version}`;
    $('#skill-updated').textContent = skill.updated_at
      ? `Updated ${dateText(skill.updated_at)}`
      : 'Current version';
    loadEditor(skill, replaceEditor);
    renderInstructions($('#skill-preview'), skill.instructions);
    editorState();
  }
  /** @param {string} text */
  function showResult(text) {
    say($('#save-result'), text);
  }
  /** Whether the owner can save this draft now. @param {string} instructions */
  const savable = (instructions) =>
    isOwner() && !state.mutationBusy && dirty() && !draftProblem(instructions, true);
  /** After a version conflict, shows the latest version and keeps the draft. @param {() => boolean} current */
  async function showLatestAfterConflict(current) {
    try {
      const latest = await api('/coordination');
      if (current()) applySkill(latest);
    } catch (latestError) {
      if (current()) handleError(latestError);
    }
    if (current())
      showResult(
        'Another version was saved first. Your draft is unchanged. Load the latest version before saving again.',
      );
  }
  async function saveSkill() {
    const instructions = editor.value;
    if (!savable(instructions)) return;
    const identity = state.me,
      current = () => identity === state.me;
    setBusy(true);
    clearError();
    showResult('');
    try {
      const result = await api('/coordination', {
        method: 'PUT',
        data: { instructions, expected_version: state.editorVersion },
      });
      if (!current()) return;
      state.editing = false;
      applySkill(result, { replaceEditor: true });
      showResult(
        result.created
          ? `Version ${result.version} saved. Agents load it when they next refresh their instructions.`
          : `Version ${result.version} is already current.`,
      );
    } catch (error) {
      if (!current()) return;
      if (error.status === 409 && error.code === 'coordination_conflict')
        await showLatestAfterConflict(current);
      else handleError(error);
    } finally {
      if (current()) {
        setBusy(false);
        onSaved();
      }
    }
  }
  /** @param {string} question @param {boolean} editing */
  function reloadEditor(question, editing) {
    const skill = state.current;
    if (state.mutationBusy || !skill || (dirty() && !confirm(question))) return;
    state.editing = editing;
    applySkill(skill, { replaceEditor: true });
    showResult('');
  }

  /** The shared instructions, fetched again only when their version changed. @returns {Promise<Skill>} */
  async function latestSkill() {
    const known = state.current;
    if (known && (await api('/coordination/version')).version === known.version) return known;
    return api('/coordination');
  }
  // Only offer an editable draft for exact historical seeds. Never change a published revision.
  function legacyDefaults() {
    return (
      state.current?.version === 1 &&
      [
        '5f901f1056bb619a7a3b1b8ca25fb3a6a061c16b0dbf31dfc31526e746c94ab5',
        '25890dadad03cbca0220bc3d57ed53e12827131816636583b0bb983d7c068c80',
        '83be5e05723a534b4d6749781e3c00d08ebf393dc4f4ea73d1e072ca25e50f07',
        '491ac2059cff6b3082b5c73e6e4df5d6f7fe99b3f73bc81edcc9932b6f8be6d7',
        'f1393750da41aac72272703142271ecb5379c5665db634f10c85cd34a3422247',
      ].includes(state.current.sha256 || '')
    );
  }
  $('#review-defaults').addEventListener('click', () => {
    if (!isOwner() || !legacyDefaults() || dirty() || state.editing) return;
    $('#edit-skill').click();
    editor.value = __OPENRELAY_WORKSPACE_DEFAULTS__;
    editor.dispatchEvent(new Event('input'));
    editor.scrollTop = 0;
  });
  $('#edit-skill').addEventListener('click', () => {
    if (isOwner()) state.editing = true;
    location.hash = 'instructions';
    renderSettingsView();
    editorState();
    editor.focus();
  });
  $('#cancel-skill').addEventListener('click', () =>
    reloadEditor('Discard your unsaved instruction changes?', false),
  );
  $('#load-latest').addEventListener('click', () =>
    reloadEditor('Replace your unsaved draft with the latest saved version?', state.editing),
  );
  editor.addEventListener('input', () => {
    saveEditorDraft();
    editorState();
    showResult('');
  });
  $('#save-skill').addEventListener('click', () => {
    void saveSkill();
  });

  return {
    /** @param {{id:string,kind:string}} principal */
    start(principal) {
      state.me = principal;
      state.mutationBusy = false;
      $('#editor-help').textContent = isOwner()
        ? 'Edit here, then save a new version for your agents.'
        : 'Only the owner can update these instructions.';
    },
    reset() {
      saveEditorDraft();
      state.me = null;
      state.current = null;
      state.editorVersion = null;
      state.editorOriginal = editor.value = '';
      state.editing = false;
      $('#skill-preview').replaceChildren();
      showResult('');
    },
    get editing() {
      return state.editing;
    },
    /** @param {boolean} busy */
    setBusy(busy) {
      state.mutationBusy = busy;
      editorState();
    },
    latest: latestSkill,
    /** @param {Skill} skill */
    display(skill) {
      if (state.current !== skill) applySkill(skill);
    },
  };
}
