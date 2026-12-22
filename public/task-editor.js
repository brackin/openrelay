// @ts-check
// Fields for creating and editing a task. The dialog handles submission and retries.
import { el } from './dom.js';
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
/** @param {HTMLSelectElement} owner */
function assigneePicker(owner, face) {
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
  return { row, show };
}
/** @param {HTMLSelectElement} owner @param {boolean} conversation */
function assignmentHint(owner, conversation) {
  if (owner.value === ANY_AGENT)
    return conversation
      ? 'This conversation’s agents can claim it.'
      : 'Any workspace agent can claim it.';
  if (!owner.value)
    return conversation
      ? 'Unassigned. No agent will be notified.'
      : 'Only you. No agent will be notified.';
  return owner.selectedOptions[0]?.disabled
    ? 'Current assignment kept. This agent is inactive.'
    : 'They’ll be notified and asked to accept.';
}

function assignmentField(form, { task, draft, context }, { name, face, me }) {
  const owner = el('select');
  let baseAssignment = assignmentValue(task || draft);
  const fresh =
    !task && draft.available_to_agents === undefined && draft.requested_to === undefined;
  let ready = false;
  let noAgents = false;
  const connect = el('a', 'text-button', 'Connect an agent', {
    href: '/agents.html#connect-agent',
  });
  connect.hidden = true;
  const linked = Boolean(task?.thread_id || context.thread_id || draft.thread_id);
  // Legacy assignments remain editable without making them new choices.
  const retainAssignment = (value) => {
    if (![...owner.options].some((option) => option.value === value)) {
      const option = new Option(
        value
          ? task && value === baseAssignment
            ? `${name(value)} (inactive)`
            : 'Agent unavailable'
          : 'No agent assigned (current)',
        value,
      );
      option.disabled = true;
      owner.append(option);
    }
    owner.value = value;
  };
  // Accepted work keeps its owner; release it before reassigning.
  const lock = (accepted) => {
    owner.disabled = accepted;
    owner.dataset.locked = String(accepted);
  };
  lock(Boolean(task?.accepted_by));
  const hint = el('small', 'task-assignment-hint', undefined, { id: 'task-assignment-hint' }),
    assignee = assigneePicker(owner, face);
  form.append(assignee.row);
  assignee.row.append(hint, connect);
  owner.append(new Option('Loading…', ''));
  hint.textContent = 'Checking who can take this task…';
  owner.setCustomValidity('Wait for task members to load.');
  owner.required = !task;
  owner.setAttribute('aria-describedby', hint.id);
  function selectionHint() {
    if (owner.disabled && task?.accepted_by)
      return 'Release this task before assigning it to someone else.';
    if (owner.value === me) return 'You’ll be responsible for this task.';
    if (noAgents && owner.value === ANY_AGENT) return 'An agent can claim this once they join.';
    return assignmentHint(owner, linked);
  }
  function selectedOwner(agents) {
    if (ready) return owner.value;
    if (!fresh) return assignmentValue({ ...task, ...draft });
    return agents.length > 1 ? ANY_AGENT : (agents[0]?.id ?? me);
  }
  const updateHint = () => {
    assignee.show();
    // A missing draft recipient must never turn into a workspace-wide offer.
    const unavailable =
      owner.selectedOptions[0]?.disabled && !(task && owner.value === baseAssignment);
    const warning = unavailable ? 'This person is unavailable. Choose someone from the list.' : '';
    owner.setCustomValidity(warning);
    hint.textContent = warning || selectionHint();
  };
  owner.addEventListener('change', updateHint);
  const populate = (members) => {
    const agents = members.filter((person) => person.kind === 'agent');
    noAgents = agents.length === 0;
    connect.hidden =
      !noAgents || !members.some((person) => person.id === me && person.kind === 'owner');
    const value = selectedOwner(agents);
    ready = true;
    owner.replaceChildren();
    if (!noAgents || !connect.hidden || value === ANY_AGENT)
      owner.append(new Option(noAgents ? 'A future agent' : 'Any agent', ANY_AGENT));
    for (const person of members.sort((a, b) => a.name.localeCompare(b.name)))
      owner.append(new Option(person.id === me ? 'Me' : person.name, person.id));
    retainAssignment(value);
    updateHint();
  };
  return {
    refreshPeople: populate,
    unavailable() {
      hint.textContent = 'Couldn’t load members. Reopen this draft to try again.';
      owner.setCustomValidity(hint.textContent);
    },
    changes() {
      if (!ready)
        return fresh
          ? {}
          : { requested_to: draft.requested_to, available_to_agents: draft.available_to_agents };
      if (task && owner.value === baseAssignment) return {};
      const available = owner.value === ANY_AGENT;
      return {
        requested_to: available ? null : owner.value || null,
        available_to_agents: available,
      };
    },
    rebase(latest) {
      lock(Boolean(latest.accepted_by));
      const adopt = latest.accepted_by || owner.value === baseAssignment;
      baseAssignment = assignmentValue(latest);
      if (adopt) retainAssignment(baseAssignment);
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
    refreshPeople: assignment.refreshPeople,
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
