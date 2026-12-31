// @ts-check
// Fields for creating and editing a task. The dialog handles submission and retries.
import { $ } from '../shared/dom.js';
/** @import {NewMessage, Person, Task, Thread} from '../types.js' */
/** @import {TaskDirectory} from './task-roster.js' */
/**
 * @typedef {Partial<Pick<Task,'accepted_by'|'requested_to'|'available_to_agents'>>} Assignment
 * @typedef {Partial<Pick<Task,'thread_id'|'source_message_id'>> & {post_to_chat?:Pick<NewMessage,'reply_to'>}} Context
 * @typedef {{task:Task|null,draft:Assignment & Context & Partial<Pick<Task,'title'|'description'>> & {expected_revision?:number},context:Context}} Editor
 */
const ANY_AGENT = 'any_agent';
/** @param {Assignment|Task} task */
const assignmentValue = (task) =>
  task.accepted_by || (task.available_to_agents ? ANY_AGENT : task.requested_to || '');
/** @typedef {{me?:string,noAgents:boolean,conversation:boolean,unchanged:boolean}} AssignmentInfo */
/** @param {AssignmentInfo} info */
function offerHint({ noAgents, conversation, unchanged }) {
  if (noAgents) return 'An agent can claim this once they join.';
  const scope = conversation ? 'in this conversation' : 'in the workspace';
  return unchanged
    ? `Any agent ${scope} can accept.`
    : `All agents ${scope} get the offer. One can accept.`;
}
/** @param {HTMLSelectElement} owner @param {AssignmentInfo} info */
function assignmentHint(owner, info) {
  const { me, conversation, unchanged } = info;
  if (owner.dataset.locked === 'true')
    return 'Release this task before assigning it to someone else.';
  if (owner.value === me) return 'You’ll need to accept this task.';
  if (owner.value === ANY_AGENT) return offerHint(info);
  if (!owner.value)
    return conversation
      ? 'Unassigned. No agent will be notified.'
      : 'Only you. No agent will be notified.';
  if (owner.selectedOptions[0]?.disabled)
    return 'This agent is inactive. The assignment is unchanged.';
  return unchanged ? 'Waiting for them to accept.' : 'They’ll be asked to accept.';
}

// The disabled placeholder preserves the existing inactive assignee without
// making them selectable for a new task.
/** @param {HTMLSelectElement} owner @param {string} value @param {{current:boolean,name:TaskDirectory['name']}} selection */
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

/** @param {HTMLFormElement} form @param {Editor} editor @param {TaskDirectory} directory */
function assigneePicker(form, { task, draft, context }, directory) {
  const { face, conversationTitle } = directory;
  const me = directory.me();
  const owner = $('select#task-owner-input', form);
  const hint = $('#task-assignment-hint', form);
  const connect = $('.task-assign a', form);
  const conversation = Boolean(task?.thread_id || context.thread_id || draft.thread_id);
  const postsCard = !task && context.post_to_chat;
  let noAgents = false;
  let destination = '';
  owner.required = !task;
  owner.setCustomValidity('Wait for task members to load.');
  let shown = face(null);
  owner.before(shown);
  /** @param {boolean} unchanged */
  function show(unchanged) {
    const chosen = owner.value === ANY_AGENT ? face(null, true) : face(owner.value || null);
    shown.replaceWith(chosen);
    shown = chosen;
    // A missing draft recipient must never turn into a workspace-wide offer.
    const unavailable = owner.selectedOptions[0]?.disabled && !unchanged;
    const warning = unavailable ? 'This person is unavailable. Choose someone from the list.' : '';
    owner.setCustomValidity(warning);
    hint.textContent =
      warning || destination + assignmentHint(owner, { me, noAgents, conversation, unchanged });
  }
  /** @param {Person[]} members @param {string} value @param {{empty:boolean,thread?:Thread}} scope */
  function populate(members, value, { empty, thread }) {
    noAgents = empty;
    // A draft resumed from Tasks still posts a card in the original conversation.
    if (postsCard && thread) destination = `Posts in ${conversationTitle(thread)}. `;
    connect.hidden =
      !noAgents || !members.some((person) => person.id === me && person.kind === 'owner');
    owner.replaceChildren();
    if (!noAgents || !connect.hidden || value === ANY_AGENT)
      owner.append(new Option(noAgents ? 'A future agent' : 'Any agent', ANY_AGENT));
    for (const person of members.toSorted((a, b) => a.name.localeCompare(b.name)))
      owner.append(new Option(person.id === me ? 'Me' : person.name, person.id));
  }
  const unavailable = () => {
    hint.textContent = 'Couldn’t load members. Reopen this draft to try again.';
    owner.setCustomValidity(hint.textContent);
  };
  return { owner, me, populate, show, unavailable };
}

/** @param {HTMLFormElement} form @param {Editor} editor @param {TaskDirectory} directory */
function assignmentField(form, editor, directory) {
  const { task, draft } = editor;
  const { owner, me, populate, show, unavailable } = assigneePicker(form, editor, directory);
  let baseAssignment = assignmentValue(task || draft);
  const fresh =
    !task && draft.available_to_agents === undefined && draft.requested_to === undefined;
  let ready = false;

  /** @param {string} value */
  const current = (value) => Boolean(task && value === baseAssignment);
  /** @param {string} value */
  const select = (value) =>
    selectAssignee(owner, value, { current: current(value), name: directory.name });
  // Accepted work keeps its owner; release it before reassigning.
  lockAssignment(owner, task);
  /** @param {Person[]} agents */
  function selectedOwner(agents) {
    if (ready) return owner.value;
    if (!fresh) return assignmentValue({ ...task, ...draft });
    return agents.length > 1 ? ANY_AGENT : (agents[0]?.id ?? me);
  }
  const updateHint = () => show(current(owner.value));
  owner.addEventListener('change', updateHint);

  return {
    owner,
    unavailable,
    /** @param {Person[]} members @param {Thread} [thread] */
    refreshPeople: (members, thread) => {
      const agents = members.filter((person) => person.kind === 'agent');
      const value = selectedOwner(agents);
      ready = true;
      populate(members, value, { empty: !agents.length, thread });
      select(value);
      updateHint();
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

/** @param {HTMLFormElement} form @param {Editor} editor @param {TaskDirectory} directory */
export function taskFields(form, { task, draft, context }, directory) {
  form.prepend(document.importNode($('template#task-editor-fields').content, true));
  const title = $('input#task-title-input', form);
  const description = $('textarea#task-description-input', form);
  title.value = draft.title ?? task?.title ?? '';
  description.value = draft.description ?? task?.description ?? '';
  const fit = () => {
    description.style.height = 'auto';
    description.style.height = description.scrollHeight + 'px';
  };
  description.addEventListener('input', fit);
  description.addEventListener('focus', fit);
  requestAnimationFrame(fit);

  const assignment = assignmentField(form, { task, draft, context }, directory);
  let baseRevision = draft.expected_revision || task?.revision;
  // Keep only local edits in the draft and PATCH. Otherwise a title-only edit
  // can overwrite a newer description after review or a reload.
  function textChanges() {
    const name = title.value.trim();
    const details = description.value.trim();
    return {
      ...(name === task?.title ? {} : { title: name }),
      ...(details === task?.description?.trim() ? {} : { description: details }),
    };
  }
  return {
    title,
    assignee: assignment.owner,
    refreshPeople: assignment.refreshPeople,
    unavailable: assignment.unavailable,
    data() {
      const fields = { ...textChanges(), ...assignment.changes() };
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
      const edits = textChanges();
      title.value = edits.title ?? latest.title;
      description.value = edits.description ?? latest.description;
      fit();
      task = latest;
      baseRevision = latest.revision;
      assignment.rebase(latest);
    },
  };
}
