// @ts-check
// Translate task commands into one request, validating edits before sending.
import { createHash, randomUUID } from 'node:crypto';
import { route } from '../shared/routes.mjs';
import {
  decimalCursor,
  fileContent,
  jsonObject,
  readOptions,
  recordId,
  sendKey,
} from './input.mjs';

const taskSwitches = [
  '--stdin',
  '--body-stdin',
  '--compact',
  '--post',
  '--clear-due',
  '--any-agent',
  '--unassigned',
  '--available',
];

/** @param {string | number | undefined} value */
function taskRevision(value) {
  if (
    !/^[1-9]\d*$/.test(String(value ?? '')) ||
    !Number.isSafeInteger(Number(value)) ||
    Number(value) >= Number.MAX_SAFE_INTEGER
  )
    throw new Error('Supply the current positive task revision with --revision N.');
  return Number(value);
}
/**
 * @param {string} command
 * @param {string[]} values
 * @param {string[]} allowed
 * @returns {Map<string, any>} Each option's value, or true for a switch.
 */
function taskOptions(command, values, allowed) {
  const options = readOptions(command, values, {
    allowed,
    switches: taskSwitches,
    misuse: () => new Error('Unknown or repeated Task option. Run help for the command format.'),
    check: (_flag, value) => {
      if (value === undefined || value.startsWith('--'))
        throw new Error('Each Task option requires a value. Use ./ for option-looking filenames.');
      return value;
    },
  });
  if (taskInputs.filter((flag) => options.has(flag)).length > 1)
    throw new Error('Choose one input: --file, --stdin, --body-file, or --body-stdin.');
  return options;
}
/** @param {unknown} value */
function taskId(value) {
  if (!recordId(value)) throw new Error('Provide a valid task or linked record ID.');
  return value;
}
// Task list and history filters: each value's check and refusal, and the query names of ID filters.
/** @type {Record<string, [(value: string) => boolean, string]>} */
const taskFilters = {
  '--limit': [
    (value) => /^[1-9]\d?$/.test(value) && Number(value) <= 50,
    'Task limit must be from 1 to 50.',
  ],
  '--after': [decimalCursor, 'Use the task endpoint’s numeric next_cursor with --after.'],
  '--archived': [(value) => ['0', '1', 'all'].includes(value), 'Use --archived 0, 1, or all.'],
  '--status': [
    (value) => ['active', 'open', 'accepted', 'blocked', 'done'].includes(value),
    'Use --status active, open, accepted, blocked, or done.',
  ],
};
const linkedRecords = { '--thread': 'thread_id', '--source-message': 'source_message_id' };
/** @type {Record<string, string>} */
const taskIdFilters = { '--assigned-to': 'assigned_to', ...linkedRecords };
/** @param {Map<string, any>} options */
function taskQuery(options) {
  const query = new URLSearchParams();
  for (const [flag, value] of options) {
    if (flag === '--available' || flag === '--compact') {
      query.set(flag.slice(2), '1');
      continue;
    }
    const filter = taskFilters[flag];
    if (filter && !filter[0](value)) throw new Error(filter[1]);
    if (taskIdFilters[flag]) taskId(value);
    query.set(taskIdFilters[flag] || flag.slice(2), value);
  }
  return query.toString();
}
/** @param {Map<string,unknown>} options */
const compactSuffix = (options) => (options.has('--compact') ? '?compact=1' : '');
const taskInputs = ['--file', '--stdin', '--body-file', '--body-stdin'];
const taskFields = [
  ...taskInputs,
  '--title',
  '--requested-to',
  '--any-agent',
  '--unassigned',
  '--due-at',
  '--due-timezone',
  '--clear-due',
];
/**
 * Each Task write: its operation, its extra options and the field a text body fills.
 * @type {Record<string, { route: import('../shared/routes.mjs').RouteName, options: string[], body?: 'description' | 'reason' | 'result', archived?: boolean }>}
 */
const taskWrites = {
  create: {
    route: 'create_task',
    options: [...taskFields, ...Object.keys(linkedRecords), '--post', '--reply-to'],
    body: 'description',
  },
  edit: { route: 'update_task', options: taskFields, body: 'description' },
  accept: { route: 'accept_task', options: [] },
  release: { route: 'release_task', options: [] },
  block: { route: 'block_task', options: [...taskInputs, '--blocked-on'], body: 'reason' },
  unblock: { route: 'unblock_task', options: [] },
  complete: { route: 'complete_task', options: taskInputs, body: 'result' },
  reopen: { route: 'reopen_task', options: [] },
  archive: { route: 'archive_task', options: [], archived: true },
  unarchive: { route: 'archive_task', options: [], archived: false },
};
// Help and profile selection must skip option values even before a task is validated.
export const taskWriteCommands = Object.keys(taskWrites).map((action) => 'task-' + action);
export const taskCommands = [
  'tasks',
  'task',
  ...taskWriteCommands,
  'task-history',
  'task-revision',
];
export const taskValueOptions = [
  '--revision',
  '--idempotency-key',
  ...Object.keys(taskFilters),
  ...Object.keys(taskIdFilters),
  ...Object.values(taskWrites).flatMap((write) => write.options),
].filter((flag) => !taskSwitches.includes(flag));

// Map option names to the fields used by the API.
const taskOptionFields = {
  '--title': 'title',
  '--requested-to': 'requested_to',
  '--due-at': 'due_at',
  '--due-timezone': 'due_timezone',
  ...linkedRecords,
  '--blocked-on': 'blocked_on',
};
/** Sets a Task input field from an option; a value the JSON input already has must agree.
 * @param {Record<string,unknown>} target @param {string} key @param {unknown} value
 */
function assign(target, key, value) {
  if (Object.hasOwn(target, key) && JSON.stringify(target[key]) !== JSON.stringify(value))
    throw new Error('JSON ' + key + ' differs from the selected option.');
  target[key] = value;
}
/** @typedef {import('./session.mjs').Session['request']} Request */
/** @param {string} command @param {string[]} args @param {Request} request */
export async function runTask(command, args, request) {
  switch (command) {
    case 'tasks': {
      const options = taskOptions(command, args, [
        ...Object.keys(taskFilters),
        ...Object.keys(taskIdFilters),
        '--available',
        '--compact',
      ]);
      return request(route('list_tasks'), { query: '?' + taskQuery(options) });
    }
    case 'task':
      return request(route('read_task', taskId(args[0])), {
        query: compactSuffix(taskOptions(command, args.slice(1), ['--compact'])),
      });
    case 'task-history': {
      const options = taskOptions(command, args.slice(1), ['--after', '--limit', '--compact']);
      // History has one form. The switch only prints it on one line.
      options.delete('--compact');
      return request(route('get_task_history', taskId(args[0])), {
        query: '?' + taskQuery(options),
      });
    }
    case 'task-revision': {
      const id = taskId(args[0]);
      const options = taskOptions(command, args.slice(2), ['--compact']);
      return request(route('read_task_revision', id, taskRevision(args[1])), {
        query: compactSuffix(options),
      });
    }
    default:
      return taskWrite(command, args, request);
  }
}

/**
 * A Task write's record ID, positional title, options and expected revision, read in that order.
 * @param {string} command
 * @param {string[]} args
 * @param {(typeof taskWrites)[string]} write
 */
function taskWriteArguments(command, args, write) {
  const create = command === 'task-create';
  const id = create ? undefined : taskId(args[0]);
  const title = create && args[0] && !args[0].startsWith('--') ? args[0] : undefined;
  const options = taskOptions(command, args.slice(create && title === undefined ? 0 : 1), [
    '--idempotency-key',
    '--compact',
    ...(create ? [] : ['--revision']),
    ...write.options,
  ]);
  if (
    ['--requested-to', '--any-agent', '--unassigned'].filter((flag) => options.has(flag)).length > 1
  )
    throw new Error('Choose --requested-to ID, --any-agent, or --unassigned.');
  const revision = create ? undefined : taskRevision(options.get('--revision'));
  return { id, title, options, revision };
}
/**
 * Text input fills the action's field directly. JSON input must agree with any selected options.
 * @param {Map<string, any>} options
 * @param {string | undefined} title
 * @param {string | undefined} bodyField
 * @returns {Promise<Record<string, any>>}
 */
async function taskInput(options, title, bodyField) {
  const source = options.has('--stdin') ? '-' : options.get('--file');
  const input = source === undefined ? {} : await fileContent('task', source);
  if (!jsonObject(input)) throw new Error('Task input must be a JSON object.');
  if (title !== undefined) assign(input, 'title', title);
  if (bodyField && (options.has('--body-file') || options.has('--body-stdin'))) {
    const path = options.has('--body-stdin') ? '-' : options.get('--body-file');
    input[bodyField] = await fileContent('task-text', path);
  }
  return input;
}
/**
 * Applies a Task write's options to its input; each must agree with the JSON input.
 * @param {Record<string, any>} input
 * @param {Map<string, any>} options
 */
function applyTaskOptions(input, options) {
  for (const [flag, field] of Object.entries(taskOptionFields))
    if (options.has(flag)) {
      const value = options.get(flag);
      assign(
        input,
        field,
        value === 'null' && !['title', 'due_at', 'due_timezone'].includes(field) ? null : value,
      );
    }
  applyTaskAssignee(input, options);
  if (options.has('--clear-due')) {
    if (options.has('--due-at') || options.has('--due-timezone'))
      throw new Error('Choose --clear-due or a deadline, not both.');
    assign(input, 'due_at', null);
    assign(input, 'due_timezone', null);
  }
  applyTaskPost(input, options);
}
/**
 * --any-agent offers a Task to every agent and --unassigned to nobody; --requested-to names one.
 * @param {Record<string, any>} input
 * @param {Map<string, any>} options
 */
function applyTaskAssignee(input, options) {
  if (options.has('--any-agent') || options.has('--unassigned')) {
    assign(input, 'available_to_agents', options.has('--any-agent'));
    assign(input, 'requested_to', null);
  } else if (options.has('--requested-to')) assign(input, 'available_to_agents', false);
}
/**
 * --post asks for a chat post, and --reply-to sets the message that post replies to.
 * @param {Record<string, any>} input
 * @param {Map<string, any>} options
 */
function applyTaskPost(input, options) {
  if (options.has('--post') && input.post_to_chat === undefined) input.post_to_chat = {};
  if (input.post_to_chat !== undefined && !jsonObject(input.post_to_chat))
    throw new Error('post_to_chat must be an object.');
  if (!options.has('--reply-to')) return;
  if (!input.post_to_chat) throw new Error('--reply-to requires --post or JSON post_to_chat.');
  assign(input.post_to_chat, 'reply_to', taskId(options.get('--reply-to')));
}
/** @type {(value: unknown, maximum: number) => boolean} */
const textOf = (value, maximum) => typeof value === 'string' && value.length <= maximum;
/**
 * A title is required to create a Task; it and the other text fields must fit their limits.
 * @param {Record<string, any>} input
 * @param {boolean} create
 */
function checkTaskText(input, create) {
  if (
    (create || input.title !== undefined) &&
    !(textOf(input.title, 160) && Boolean(input.title.trim()))
  )
    throw new Error('A task title must contain 1–160 characters.');
  for (const [field, maximum] of Object.entries({
    description: 12000,
    result: 12000,
    reason: 4000,
  })) {
    if (input[field] !== undefined && !textOf(input[field], maximum))
      throw new Error('Task ' + field + ' must be text of at most ' + maximum + ' characters.');
  }
}
/**
 * Linked IDs must be valid, and an available Task names no owner.
 * @param {Record<string, any>} input
 */
function checkTaskLinks(input) {
  for (const field of ['requested_to', 'thread_id', 'source_message_id', 'blocked_on'])
    if (input[field] != null) taskId(input[field]);
  if (typeof input.requested_to === 'string' && input.requested_to.toLowerCase() === 'any')
    throw new Error(
      'Use --any-agent, not --requested-to any. JSON uses available_to_agents:true and requested_to:null.',
    );
  if (input.available_to_agents !== undefined && typeof input.available_to_agents !== 'boolean')
    throw new Error('available_to_agents must be true or false.');
  if (input.available_to_agents && input.requested_to != null)
    throw new Error('An available task cannot also request a specific owner.');
}
const isoDateTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
/** @type {(value: unknown) => boolean} */
function knownTimeZone(value) {
  if (typeof value !== 'string' || value.length > 100) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}
/**
 * A deadline is an ISO date-time with an offset, in a known time zone.
 * @param {Record<string, any>} input
 */
function checkTaskDue(input) {
  if (
    input.due_at != null &&
    !(
      typeof input.due_at === 'string' &&
      isoDateTime.test(input.due_at) &&
      Number.isFinite(Date.parse(input.due_at))
    )
  )
    throw new Error('due_at must be an ISO date-time with Z or an explicit UTC offset.');
  if (input.due_timezone != null && !knownTimeZone(input.due_timezone))
    throw new Error('due_timezone must be a valid IANA time zone, such as America/Los_Angeles.');
}
/**
 * Blocking needs a reason and completing needs a result.
 * @param {Record<string, any>} input
 * @param {string} action
 */
function checkTaskOutcome(input, action) {
  if (action === 'block' && !input.reason?.trim())
    throw new Error(
      'Blocking needs a reason: use --body-file, --body-stdin, or JSON {reason,blocked_on?}.',
    );
  if (action === 'complete' && !input.result?.trim())
    throw new Error('Completion needs a result: use --body-file, --body-stdin, or JSON {result}.');
}
/**
 * The input's retry key: --idempotency-key or the environment's, which must match a JSON key,
 * else the JSON key or a new one.
 * @param {Record<string, any>} input
 * @param {Map<string, any>} options
 * @param {[string, string | undefined]} operation
 */
function taskKey(input, options, operation) {
  const explicit = options.get('--idempotency-key') ?? process.env.OPENRELAY_IDEMPOTENCY_KEY;
  const intent = process.env.OPENRELAY_OPERATION_ID ?? process.env.OPENRELAY_TURN;
  const generated = intent
    ? createHash('sha256')
        .update(
          JSON.stringify([
            intent,
            operation,
            process.env.OPENRELAY_OPERATION_ID === undefined ? input : null,
          ]),
        )
        .digest('hex')
    : randomUUID();
  const key = sendKey(explicit ?? input.idempotency_key ?? generated, 160);
  if (
    explicit !== undefined &&
    input.idempotency_key !== undefined &&
    key !== input.idempotency_key
  )
    throw new Error('JSON idempotency_key differs from the selected retry key.');
  input.idempotency_key = key;
  return key;
}
/**
 * One Task write: its options and input become a keyed request at the expected revision.
 * @param {string} command
 * @param {string[]} args
 * @param {Request} request
 */
async function taskWrite(command, args, request) {
  const action = command.slice('task-'.length);
  if (!Object.hasOwn(taskWrites, action)) throw new Error('Unknown task command: ' + command);
  const write = taskWrites[action];
  const { id, title, options, revision } = taskWriteArguments(command, args, write);
  const input = await taskInput(options, title, write.body);
  applyTaskOptions(input, options);
  checkTaskText(input, action === 'create');
  checkTaskLinks(input);
  checkTaskDue(input);
  checkTaskOutcome(input, action);
  if (write.archived !== undefined) input.archived = write.archived;
  if (revision !== undefined) {
    if (input.expected_revision !== undefined && input.expected_revision !== revision)
      throw new Error('JSON expected_revision differs from --revision.');
    input.expected_revision = revision;
  }
  const key = taskKey(input, options, [write.route, id]);
  const result = await request(route(write.route, ...(id === undefined ? [] : [id])), {
    query: compactSuffix(options),
    body: input,
    send: true,
    key,
  });
  return { ...result, idempotency_key: key };
}
