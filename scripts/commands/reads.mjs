// @ts-check
// Page options belong to the read that consumes them.
import { isSearchPage } from '../shared/search-terms.mjs';
import { route } from '../shared/routes.mjs';
import { emitReactionUpdates } from './reaction-cursor.mjs';
import { requireArgs, bigCursor, readOptions, recordId, between, safeCount } from './input.mjs';
import { inboxMessages, pages } from './session.mjs';
/** @typedef {import('./session.mjs').Session} Session */
/** @typedef {import('../shared/routes.mjs').Target} Target */
/** @param {string} command @param {string[]} flags */
function singlePageQuery(command, flags) {
  const thread = command === 'thread';
  const invalid = () =>
    new Error(
      'Use --page [--after CURSOR] ' +
        (thread ? '[--order asc|desc] ' : '') +
        '[--limit 1..100] for a bounded page; use each option once.',
    );
  const options = readOptions(command, flags, {
    allowed: thread
      ? ['--page', '--after', '--order', '--limit']
      : ['--page', '--after', '--limit'],
    switches: ['--page'],
    misuse: invalid,
    check: (flag, value) => {
      if (flag === '--order') {
        if (!['asc', 'desc'].includes(value ?? '')) throw new Error('Order must be asc or desc.');
        return value;
      }
      if (!safeCount(value) || (flag === '--limit' && !between(value, 100))) throw invalid();
      return Number(value);
    },
  });
  if (!options.has('--page') && !options.has('--order')) throw invalid();
  const order = options.has('--order') ? `&order=${options.get('--order')}` : '';
  return `?after=${options.get('--after') ?? 0}&limit=${options.get('--limit') ?? 100}${order}`;
}
/** @param {string[]} values */
export function mailboxOptions(values) {
  const flags = values.filter((value) => value !== '--attention-only');
  if (values.length - flags.length > 1) throw new Error('Use --attention-only once.');
  return { flags, query: flags.length < values.length ? '&attention_only=1' : '' };
}
/** @param {string} command @param {string[]} values */
function reactionQuery(command, values) {
  const misuse = () =>
    new Error('Use reaction-updates [--after CURSOR] [--limit 1-50], with each option once.');
  const options = readOptions(command, values, {
    allowed: ['--after', '--limit'],
    misuse,
    check: (flag, value) => {
      if (value === undefined) throw misuse();
      if (flag === '--after') {
        if (!/^\d{1,19}$/.test(value) || bigCursor(value))
          throw new Error(
            'Reaction cursor must be a nonnegative decimal integer up to 9223372036854775807.',
          );
        return BigInt(value).toString();
      }
      if (!/^\d{1,2}$/.test(value) || !between(value, 50))
        throw new Error('Reaction limit must be between 1 and 50.');
      return String(Number(value));
    },
  });
  const query = new URLSearchParams();
  for (const [flag, value] of options) query.set(flag.slice(2), String(value));
  return query;
}
/** @param {string[]} values */
function inboxOptions(values) {
  if (values[0] === 'ack')
    throw new Error(
      'Use ack MESSAGE_ID (not inbox ack). Acknowledge only after handling that message.',
    );
  const mailbox = mailboxOptions(values),
    flags = [],
    reactions = [];
  const switches = new Set();
  for (let index = 0; index < mailbox.flags.length; index++) {
    const name = mailbox.flags[index];
    if (name === '--managed' || name === '--no-updates') {
      if (switches.has(name)) throw new Error(`Use ${name} once.`);
      switches.add(name);
    } else if (['--reaction-after', '--reaction-limit'].includes(name))
      reactions.push(name.replace('--reaction-', '--'), mailbox.flags[++index]);
    else flags.push(name);
  }
  if (reactions.length && !flags.includes('--page'))
    throw new Error(
      'Use inbox --page with --reaction-after or --reaction-limit so reaction_updates and its cursor are returned.',
    );
  let query = mailbox.query;
  for (const [name, value] of reactionQuery('inbox', reactions))
    query += `&reaction_${name}=${value}`;
  return {
    flags,
    query,
    noUpdates: switches.has('--no-updates'),
    managed: switches.has('--managed'),
  };
}
/** @param {string} command @param {string[]} flags */
function boundedTopicQuery(command, flags) {
  if (flags.includes('--order'))
    throw new Error(
      'topic-catch-up takes no --order. Use topic ROOT_ID --order desc for newest replies or topic-catch-up ROOT_ID --after SEQ to read forward.',
    );
  const misuse = () => new Error('Use --after SEQUENCE and --limit 1..50, each at most once.');
  const options = readOptions(command, flags, {
    allowed: ['--after', '--limit'],
    misuse,
    check: (flag, value) => {
      if (!safeCount(value)) throw misuse();
      if (flag === '--limit' && !between(value, 50))
        throw new Error('Limit must be an integer from 1 to 50.');
      return value;
    },
  });
  if (!options.has('--after'))
    throw new Error(
      'Use topic-catch-up ROOT_ID --after SEQUENCE; use 0 for the first page, then next_cursor.',
    );
  return `after=${options.get('--after')}&limit=${options.get('--limit') ?? 10}`;
}
// The two halves of an activity cursor can exceed Number.MAX_SAFE_INTEGER. Keep the wire text.
/** @param {string} after */
function activityCursor(after) {
  if (after === '0') return true;
  const parts =
    /^activity:(0|[1-9]\d{0,18}):([1-9]\d{0,18})(?::(0|[1-9]\d{0,18}):(0|[1-9]\d{0,18}))?$/.exec(
      after,
    );
  return parts && parts.slice(1).every((part) => part === undefined || !bigCursor(part));
}
/** @param {Session} session */
function chats(session) {
  const misuse = () =>
    new Error(
      'Use chats [--brief] [--page [--sort created|activity] [--order asc|desc] [--after CURSOR] [--limit 1..100]]. Keep sort and order when paging.',
    );
  const options = readOptions('chats', session.args, {
    allowed: ['--page', '--brief', '--sort', '--order', '--after', '--limit'],
    switches: ['--page', '--brief'],
    misuse,
    check: (flag, value) => {
      if (
        !value ||
        (flag === '--sort' && !['created', 'activity'].includes(value)) ||
        (flag === '--order' && !['asc', 'desc'].includes(value)) ||
        (flag === '--limit' && !between(value, 100))
      )
        throw misuse();
      return value;
    },
  });
  const target = route('list_threads');
  const brief = options.has('--brief') ? '&compact=1' : '';
  if (!options.has('--page')) {
    if (options.size > Number(options.has('--brief'))) throw misuse();
    return pages(session, target, { query: brief });
  }
  const sort = options.get('--sort');
  const after = String(options.get('--after') ?? '0');
  if (!(sort === 'activity' ? activityCursor(after) : safeCount(after))) throw misuse();
  const query = new URLSearchParams({ after, limit: String(options.get('--limit') ?? 100) });
  if (sort) query.set('sort', String(sort));
  if (options.has('--order')) query.set('order', String(options.get('--order')));
  return session.request(target, { query: '?' + query + brief });
}
/**
 * start, inbox --page and reaction-updates share one cursor and only save it after output.
 * @param {Session} session
 * @param {URLSearchParams} parameters
 * @param {{ knownVersion?: number, managed?: boolean, project?: Parameters<typeof emitReactionUpdates>[0]['project'] }} [options]
 */
export function reactionUpdates(session, parameters, { project, knownVersion, managed } = {}) {
  const { command, request, base, config, signedIn, compactOutput } = session;
  const inbox = command === 'start' || command === 'inbox';
  const target = inbox ? route('check_inbox') : route('get_reaction_updates');
  const prefix = inbox ? 'reaction_' : '';
  return emitReactionUpdates({
    instance: base,
    expectedPrincipalId: config.principal_id,
    identity: signedIn,
    inbox,
    project,
    compact: compactOutput,
    after: parameters.get(prefix + 'after') ?? undefined,
    limit: Number(parameters.get(prefix + 'limit') ?? 20),
    load: (after) => {
      if (after !== undefined) parameters.set(prefix + 'after', after);
      if (command === 'start') {
        parameters.set('include_context', '1');
        if (knownVersion !== undefined) parameters.set('since', String(knownVersion));
      }
      const encoded = parameters.toString();
      return request(target, { query: encoded ? '?' + encoded : '', managed });
    },
  });
}
/** @param {Session} session @param {Target} target @param {string[]} flags */
function topicPage(session, target, flags) {
  const { command, request, compactQuery } = session;
  const newest = command !== 'topic';
  const options = readOptions(command, flags, {
    allowed: ['--page', '--after', '--order', '--limit'],
    switches: ['--page'],
    misuse: () =>
      new Error(
        'Use [--page [--after CURSOR]] [--order asc|desc] [--limit 1..100] for a bounded page; use each option once.',
      ),
    check: (flag, value) => {
      if (flag === '--after' && !safeCount(value))
        throw new Error('Cursor must be a nonnegative safe integer.');
      if (flag === '--limit' && !between(value, 100))
        throw new Error('Limit must be an integer from 1 to 100.');
      if (flag === '--order' && !['asc', 'desc'].includes(value ?? ''))
        throw new Error('Order must be asc or desc.');
      return flag === '--limit' ? Number(value) : value;
    },
  });
  if (options.has('--after') && !options.has('--page'))
    throw new Error('Use --page --after CURSOR to continue a bounded page.');
  return request(target, {
    query: `?after=${options.get('--after') ?? '0'}&limit=${options.get('--limit') ?? 20}&order=${options.get('--order') ?? (newest ? 'desc' : 'asc')}${compactQuery}`,
  });
}

/** @param {Session} session @param {(value: unknown) => Promise<unknown>} project */
export function inbox(session, project) {
  const { args, command } = session;
  const { flags, query, noUpdates, managed } = inboxOptions(args);
  if (!flags.length) return inboxMessages(session, query + session.compactQuery, managed);
  const parameters = new URLSearchParams(
    singlePageQuery(command, flags) + query + session.compactQuery,
  );
  if (noUpdates) parameters.set('include_updates', '0');
  return reactionUpdates(session, parameters, { project, managed });
}
/** @param {Session} session */
function reactionFeed(session) {
  return reactionUpdates(session, reactionQuery(session.command, session.args));
}
// Search accepts flags before, between or after the words.
/** @param {URLSearchParams} params @param {string} flag @param {string} value */
function searchOption(params, flag, value) {
  switch (flag) {
    case '--thread':
      if (!recordId(value) || value.startsWith('--'))
        throw new Error('Provide a valid conversation ID for --thread.');
      params.set('thread_id', value);
      break;
    case '--limit':
      if (!between(value, 50)) throw new Error('Limit must be an integer from 1 to 50.');
      params.set('limit', value);
      break;
    case '--before':
      if (params.has('before') || !safeCount(value))
        throw new Error('Provide --before once with a nonnegative message sequence.');
      params.set('before', value);
      break;
    default:
      throw new Error('Unknown option: ' + flag);
  }
}
/** @param {Session} session */
async function searchMessages({ args, request }) {
  const terms = [];
  const params = new URLSearchParams();
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token.startsWith('--')) searchOption(params, token, args[++i]);
    else terms.push(token);
  }
  const q = terms.join(' ').trim();
  if (!q)
    throw new Error(
      'Provide search keywords: openrelay search QUERY [--thread ID] [--before SEQ] [--limit N]',
    );
  params.set('q', q);
  const result = await request(route('search_messages'), { query: '?' + params.toString() });
  const before = params.get('before');
  if (before !== null && !isSearchPage(result, q, Number(before)))
    throw new Error(
      'Couldn’t load earlier search results. Check that the server supports --before.',
    );
  return result;
}
/** @type {Record<string, import('./session.mjs').Command>} */
export const readCommands = {
  team: (session) => topicPage(session, route('list_team_topics'), session.args),
  topics(session) {
    const { args } = session;
    const hasThread = args[0] && !args[0].startsWith('--');
    const target = route('list_topics', hasThread ? args[0] : 'thr_team');
    return topicPage(session, target, hasThread ? args.slice(1) : args);
  },
  topic(session) {
    const { args } = session;
    requireArgs(args, 1);
    return topicPage(session, route('read_topic', args[0]), args.slice(1));
  },
  'topic-catch-up'(session) {
    const { command, args, request, compactQuery } = session;
    if (!recordId(args[0])) throw new Error('Provide a valid topic root message ID.');
    return request(route('catch_up_topic', args[0]), {
      query: '?' + boundedTopicQuery(command, args.slice(1)) + compactQuery,
    });
  },
  principals: ({ request }) => request(route('list_principals')),
  chats,
  'reaction-updates': reactionFeed,
  get_reaction_updates: reactionFeed,
  message({ args, request }) {
    if (args.length !== 1 || !recordId(args[0]) || args[0].startsWith('--'))
      throw new Error('Use message MESSAGE_ID.');
    return request(route('read_message', args[0]));
  },
  thread(session) {
    const { args, command, request, compactQuery } = session;
    requireArgs(args, 1);
    const target = route('read_thread', args[0]);
    return args.length > 1
      ? request(target, { query: singlePageQuery(command, args.slice(1)) + compactQuery })
      : pages(session, target, { query: compactQuery });
  },
  search: searchMessages,
  search_messages: searchMessages,
};
