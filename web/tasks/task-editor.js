// @ts-check
// Fields for creating and editing a task. The dialog handles submission and retries.
import { el } from '../shared/dom.js';
import { taskIcon as icon } from './task-cards.js';
const ANY_AGENT = 'any_agent';
const assignmentValue = (task) =>
  task.accepted_by || (task.available_to_agents ? ANY_AGENT : task.requested_to || '');
// A task's title and details read as one writing area: a large title over its details, which
// grow with what you write.
/** @param {HTMLInputElement} title @param {HTMLTextAreaElement} details */
function writingArea(title, details) {
  const area = el('div', 'task-compose');
  title.id = 'task-title-input';
  details.id = 'task-description-input';
  const fit = () => {
    details.style.height = 'auto';
    details.style.height = details.scrollHeight + 'px';
  };
  details.addEventListener('input', fit);
  details.addEventListener('focus', fit);
  requestAnimationFrame(fit);
  area.append(
    el('label', 'sr-only', 'Task', { for: title.id }),
    title,
    el('label', 'sr-only', 'Details', { for: details.id }),
    details,
  );
  return area;
}
// The picker uses the same owner symbol as the list and detail.
function assigneePicker(form, face, required) {
  const owner = el('select');
  owner.id = 'task-owner-input';
  const row = el('div', 'task-assign'),
    pill = el('span', 'task-assignee');
  let shown = face(null);
  pill.append(shown, owner, icon('down'));
  row.append(el('label', 'task-assign-label', 'Assign to', { for: owner.id }), pill);
  const show = () => {
    const chosen = owner.value === ANY_AGENT ? face(null, true) : face(owner.value || null);
    shown.replaceWith(chosen);
    shown = chosen;
  };
  const connect = el('a', 'text-button', 'Connect an agent', {
    href: '/agents.html#connect-agent',
  });
  connect.hidden = true;
  const hint = el('small', 'task-assignment-hint', undefined, { id: 'task-assignment-hint' });
  form.append(row);
  row.append(hint, connect);
  owner.append(new Option('Loading…', ''));
  hint.textContent = 'Checking who can take this task…';
  owner.setCustomValidity('Wait for task members to load.');
  owner.required = required;
  owner.setAttribute('aria-describedby', hint.id);
  return { owner, connect, hint, show };
}

/** @param {HTMLSelectElement} owner */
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

function assignmentChanges(value) {
  const available = value === ANY_AGENT;
  return { requested_to: available ? null : value || null, available_to_agents: available };
}
function lockAssignment(owner, task) {
  owner.disabled = Boolean(task?.accepted_by);
  owner.dataset.locked = String(owner.disabled);
}

function assignmentField(form, { task, draft, context }, { name, face, me }) {
  const { owner, connect, hint, show } = assigneePicker(form, face, !task);
  let baseAssignment = assignmentValue(task || draft);
  const fresh =
    !task && draft.available_to_agents === undefined && draft.requested_to === undefined;
  let ready = false;
  let noAgents = false;
  const linked = Boolean(task?.thread_id || context.thread_id || draft.thread_id);

  const current = (value) => Boolean(task && value === baseAssignment);
  const select = (value) => selectAssignee(owner, value, { current: current(value), name });
  // Accepted work keeps its owner; release it before reassigning.
  lockAssignment(owner, task);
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
    rebase(latest) {
      lockAssignment(owner, latest);
      const adopt = latest.accepted_by || owner.value === baseAssignment;
      baseAssignment = assignmentValue(latest);
      if (adopt) select(baseAssignment);
      updateHint();
    },
  };
}

export function taskFields(form, { task, draft, context }, directory) {
  const title = el('input', 'task-title-field');
  title.value = draft.title;
  title.required = true;
  title.maxLength = 160;
  title.placeholder = 'Task title';
  title.autocomplete = 'off';
  const description = el('textarea', 'task-details-field');
  description.value = draft.description || '';
  description.rows = 3;
  description.maxLength = 12000;
  description.placeholder = 'Add details or the outcome you have in mind (optional)';
  form.append(writingArea(title, description));

  const assignment = assignmentField(form, { task, draft, context }, directory);
  let baseRevision = draft.expected_revision || task?.revision;
  return {
    title,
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
    rebase(latest) {
      baseRevision = latest.revision;
      assignment.rebase(latest);
    },
  };
}
