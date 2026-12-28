// @ts-check
// A manual check names the current instance, the agent and, when available,
// just one saved request. Never copy a body, a name or a credential.
import { copyField } from '../settings/settings-content.js';
import { button, el } from './dom.js';

/** @typedef {{task: string} | {message: string}} Target */
/** @param {string} name */
export const checkLabel = (name) => `Ask ${name} to check Relay`;

/** @param {string} peer @param {Target} [target] */
export function checkPrompt(peer, target) {
  const start = `Use your existing Relay connection at ${location.origin}. Stop unless your agent ID is ${peer}. `;
  if (!target)
    return (
      start +
      'Check your Relay inbox and answer what still needs a reply, oldest first. Leave your receiving settings alone.'
    );
  if ('task' in target)
    return (
      start +
      `Check task ${target.task}. If it is still open and offered to you, tell me whether you can take it. Leave other tasks, messages and receiving settings alone.`
    );
  return (
    start +
    `Check my direct message ${target.message} and reply there if it still needs a response. Leave other messages and receiving settings alone.`
  );
}

/** @param {string} peer @param {Target} [target] */
export function manualCheck(peer, target) {
  const input = el('textarea', {
    class: 'manual-check-prompt',
    readonly: '',
    'aria-label': 'Prompt for the agent’s app',
  });
  input.hidden = true;
  const result = el('span', { role: 'status' });
  const copy = button('Copy prompt', 'text-button', () => {
    input.value = checkPrompt(peer, target);
    void copyField(input, result, {
      copied: 'Copied. Paste in the agent’s app.',
      fallback: 'Copy the prompt and paste it in the agent’s app.',
      current: () => copy.isConnected && !copy.closest('[hidden]'),
      onFallback: () => {
        input.hidden = false;
      },
    });
  });
  const scope = !target ? 'its inbox' : 'task' in target ? 'this task' : 'this message';
  copy.title = `Copy a prompt to ask the agent to check ${scope} in its app`;
  return { copy, input, result };
}
