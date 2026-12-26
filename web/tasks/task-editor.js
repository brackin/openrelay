// @ts-check
// Fields for creating and editing a task. The dialog handles submission and retries.
import { $ } from '../shared/dom.js';
/** @import {Person} from '../types.js' */
/** @import {Task} from './task-actions.js' */
/**
 * @typedef {{accepted_by?:string|null,requested_to?:string|null,available_to_agents?:boolean}} Assignment
 * @typedef {{thread_id?:string|null,source_message_id?:string,post_to_chat?:boolean}} Context
 * @typedef {{task:Task|null,draft:Assignment & Context & {title:string,description?:string,expected_revision?:number},context:Context}} Editor
 * @typedef {{name:(id:string|null)=>string,face:(id:string|null,anyAgent?:boolean)=>HTMLElement,me?:string}} Directory
 */
const ANY_AGENT = 'any_agent';
/** @param {Assignment|Task} task */
const assignmentValue = (task) =>
  task.accepted_by || (task.available_to_agents ? ANY_AGENT : task.requested_to || '');
/** @param {HTMLSelectElement} owner @param {{me?:string,noAgents:boolean,conversation:boolean}} options */
function assignmentHint(owner, { me, noAgents, conversation }) {
  if (owner.dataset.locked === 'true')
    return 'Release this task before assigning it to someone else.';
  if (owner.value === me) return 'You’ll be responsible for this task.';
  if (owner.value === ANY_AGENT) {
    if (noAgents) return 'An agent can claim this once they join.';
    return conversation
      ? 'This conversation’s agents can claim it.'
      : 'Any workspace agent can claim it.';
  }
  if (!owner.value)
    return conversation
      ? 'Unassigned. No agent will be notified.'
      : 'Only you. No agent will be notified.';
  return owner.selectedOptions[0]?.disabled
    ? 'Current assignment kept. This agent is inactive.'
    : 'They’ll be notified and asked to accept.';
}

// The disabled placeholder preserves the existing inactive assignee without
// making them selectable for a new task.
/** @param {HTMLSelectElement} owner @param {string} value @param {{current:boolean,name:Directory['name']}} selection */
function selectAssignee(owner, value, { current, name }) {
  if (![...owner.options].some((option) => option.value === value)) {
    const label = !value
      ? 'No agent assigned (current)'
      : current
        ? `${name(value)} (inactive)`
        : 'Agent unavailable';
    const option = new Option(label, value);
    option.disabled = true;
    owner.append(option);
  }
  owner.value = value;
}

/** @param {string} value */
function assignmentChanges(value) {
  const available = value === ANY_AGENT;
  return { requested_to: available ? null : value || null, available_to_agents: available };
}
/** @param {HTMLSelectElement} owner @param {Task|null} task */
function lockAssignment(owner, task) {
  owner.disabled = Boolean(task?.accepted_by);
  owner.dataset.locked = String(owner.disabled);
}

/** @param {HTMLFormElement} form @param {Directory['face']} face @param {boolean} required */
function assigneePicker(form, face, required) {
  const owner = $('select#task-owner-input', form);
  const hint = $('#task-assignment-hint', form);
  const connect = $('.task-assign a', form);
  owner.required = required;
  owner.setCustomValidity('Wait for task members to load.');
  let shown = face(null);
  owner.before(shown);
  function show() {
    const chosen = owner.value === ANY_AGENT ? face(null, true) : face(owner.value || null);
    shown.replaceWith(chosen);
    shown = chosen;
  }
  return { owner, hint, connect, show };
}

/** @param {HTMLFormElement} form @param {Editor} editor @param {Directory} directory */
function assignmentField(form, { task, draft, context }, { name, face, me }) {
  const { owner, hint, connect, show } = assigneePicker(form, face, !task);
  let baseAssignment = assignmentValue(task || draft);
  const fresh =
    !task && draft.available_to_agents === undefined && draft.requested_to === undefined;
  let ready = false;
  let noAgents = false;
  const linked = Boolean(task?.thread_id || context.thread_id || draft.thread_id);

  /** @param {string} value */
  const current = (value) => Boolean(task && value === baseAssignment);
  /** @param {string} value */
  const select = (value) => selectAssignee(owner, value, { current: current(value), name });
  // Accepted work keeps its owner; release it before reassigning.
  lockAssignment(owner, task);
  /** @param {Person[]} agents */
  function selectedOwner(agents) {
    if (ready) return owner.value;
    if (!fresh) return assignmentValue({ ...task, ...draft });
    return agents.length > 1 ? ANY_AGENT : (agents[0]?.id ?? me);
  }
  const updateHint = () => {
    show();
    // A missing draft recipient must never turn into a workspace-wide offer.
    const unavailable = owner.selectedOptions[0]?.disabled && !current(owner.value);
    const warning = unavailable ? 'This person is unavailable. Choose someone from the list.' : '';
    owner.setCustomValidity(warning);
    hint.textContent = warning || assignmentHint(owner, { me, noAgents, conversation: linked });
  };
  owner.addEventListener('change', updateHint);

  return {
    /** @param {Person[]} members */
    refreshPeople(members) {
      const agents = members.filter((person) => person.kind === 'agent');
      noAgents = agents.length === 0;
      connect.hidden =
        !noAgents || !members.some((person) => person.id === me && person.kind === 'owner');
      const value = selectedOwner(agents);
      ready = true;
      owner.replaceChildren();
      if (!noAgents || !connect.hidden || value === ANY_AGENT)
        owner.append(new Option(noAgents ? 'A future agent' : 'Any agent', ANY_AGENT));
      for (const person of members.toSorted((a, b) => a.name.localeCompare(b.name)))
        owner.append(new Option(person.id === me ? 'Me' : person.name, person.id));
      select(value);
      updateHint();
    },
    unavailable() {
      hint.textContent = 'Couldn’t load members. Reopen this draft to try again.';
      owner.setCustomValidity(hint.textContent);
    },
    changes() {
      if (ready) return current(owner.value) ? {} : assignmentChanges(owner.value);
      if (fresh) return {};
      return { requested_to: draft.requested_to, available_to_agents: draft.available_to_agents };
    },
    /** @param {Task} latest */
    rebase(latest) {
      lockAssignment(owner, latest);
      const adopt = latest.accepted_by || owner.value === baseAssignment;
      baseAssignment = assignmentValue(latest);
      if (adopt) select(baseAssignment);
      updateHint();
    },
  };
}

/** @param {HTMLFormElement} form @param {Editor} editor @param {Directory} directory */
export function taskFields(form, { task, draft, context }, directory) {
  form.prepend(document.importNode($('template#task-editor-fields').content, true));
  const title = $('input#task-title-input', form);
  const description = $('textarea#task-description-input', form);
  title.value = draft.title;
  description.value = draft.description || '';
  const fit = () => {
    description.style.height = 'auto';
    description.style.height = description.scrollHeight + 'px';
  };
  description.addEventListener('input', fit);
  description.addEventListener('focus', fit);
  requestAnimationFrame(fit);

  const assignment = assignmentField(form, { task, draft, context }, directory);
  let baseRevision = draft.expected_revision || task?.revision;
  return {
    title,
    /** @param {Person[]} members */
    refreshPeople: (members) => assignment.refreshPeople(members),
    unavailable: () => assignment.unavailable(),
    data() {
      const fields = {
        title: title.value.trim(),
        description: description.value.trim(),
        ...assignment.changes(),
      };
      if (task) return { ...fields, expected_revision: baseRevision };
      return {
        ...fields,
        thread_id: context.thread_id || draft.thread_id || null,
        ...(context.source_message_id ? { source_message_id: context.source_message_id } : {}),
        ...(context.post_to_chat ? { post_to_chat: context.post_to_chat } : {}),
      };
    },
    /** @param {Task} latest */
    rebase(latest) {
      baseRevision = latest.revision;
      assignment.rebase(latest);
    },
  };
}
