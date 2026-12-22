// @ts-check
// Page options belong to the read that consumes them. Keep compact projection after validation.
import { route } from './client-routes.mjs';
import { emitReactionUpdates } from './reaction-cursor.mjs';
import { bigCursor, readOptions, recordId, between, safeCount } from './cli-input.mjs';
import { pages, compactRead } from './cli-session.mjs';
/** @typedef {import('./cli-session.mjs').Session} Session */
/** @typedef {import('./client-routes.mjs').Target} Target */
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
export function mailboxOptions(values) {
  const flags = values.filter((value) => value !== '--attention-only');
  if (values.length - flags.length > 1) throw new Error('Use --attention-only once.');
  return { flags, query: flags.length < values.length ? '&attention_only=1' : '' };
}
function reactionQuery(command, values, prefix = '') {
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
  for (const [flag, value] of options) query.set(prefix + flag.slice(2), String(value));
  return query.toString();
}
function inboxOptions(values) {
  if (values[0] === 'ack')
    throw new Error(
      'Use ack MESSAGE_ID (not inbox ack). Acknowledge only after handling that message.',
    );
  const mailbox = mailboxOptions(values),
    flags = [],
    reactions = [];
  let noUpdates = false;
  for (let index = 0; index < mailbox.flags.length; index++) {
    const name = mailbox.flags[index];
    if (name === '--no-updates') {
      if (noUpdates) throw new Error('Use --no-updates once.');
      noUpdates = true;
    } else if (name === '--reaction-after' || name === '--reaction-limit')
      reactions.push(name.replace('--reaction-', '--'), mailbox.flags[++index]);
    else flags.push(name);
  }
  if (reactions.length && !flags.includes('--page'))
    throw new Error(
      'Use inbox --page with --reaction-after or --reaction-limit so reaction_updates and its cursor are returned.',
    );
  const query = [
    reactionQuery('inbox', reactions, 'reaction_'),
    noUpdates ? 'include_updates=0' : '',
  ]
    .filter(Boolean)
    .map((part) => '&' + part)
    .join('');
  return { flags, query: mailbox.query + query };
}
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
/**
 * thread ID's history: every message oldest first, or one bounded page. --order desc starts the
 * page at the newest message; next_cursor then continues to older ones.
 * @param {Session} session @param {string} id @param {string[]} flags
 */
function threadPage(session, id, flags) {
  const { command, request, compactQuery } = session;
  if (!flags.length) return pages(session, route('read_thread', id), compactQuery);
  return request(route('read_thread', id), {
    query: singlePageQuery(command, flags) + compactQuery,
  });
}
/**
 * Prints one validated page of quiet reaction updates (alone, or inside an inbox page, where
 * their cursor parameters start with reaction_).
 * @param {Session} session
 * @param {URLSearchParams} parameters
 * @param {{ inbox?: boolean, project?: (value: any) => Promise<unknown>, compact?: boolean, identity?: () => Promise<any> }} [options]
 */
function reactionUpdates({ request, base, config, signedIn }, parameters, options = {}) {
  const target = options.inbox ? route('check_inbox') : route('get_reaction_updates');
  const prefix = options.inbox ? 'reaction_' : '';
  return emitReactionUpdates({
    instance: base,
    expectedPrincipalId: config.principal_id,
    identity: signedIn,
    ...options,
    after: parameters.get(prefix + 'after') ?? undefined,
    limit: Number(parameters.get(prefix + 'limit') ?? 20),
    load: (after) => {
      if (after !== undefined) parameters.set(prefix + 'after', after);
      const encoded = parameters.toString();
      return request(target, { query: encoded ? '?' + encoded : '' });
    },
  });
}
/** @param {Session} session @param {Target} target @param {string[]} flags */
function topicPage({ command, request, compactQuery }, target, flags) {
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

/** @param {Session} session */
async function inbox(session) {
  const { args, command } = session;
  const { flags, query } = inboxOptions(args);
  if (!flags.length) {
    const items = await pages(session, route('check_inbox'), query + session.compactQuery);
    return session.compact ? compactRead(session, items) : items;
  }
  return reactionUpdates(
    session,
    new URLSearchParams(singlePageQuery(command, flags).slice(1) + query + session.compactQuery),
    {
      inbox: true,
      project: session.compact ? (page) => compactRead(session, page) : undefined,
      compact: session.compact,
    },
  );
}
/** @param {Session} session @returns {Record<string,import('./cli-session.mjs').Command>} */
export function readCommands(session) {
  const { command, args, request } = session;
  const present = async (value) => (session.compact ? compactRead(session, await value) : value);
  const listing = (target, flags) =>
    flags.length
      ? request(target, { query: singlePageQuery(command, flags) })
      : pages(session, target);
  const topic = (target, flags) => present(topicPage(session, target, flags));
  const reactionFeed = async () =>
    reactionUpdates(session, new URLSearchParams(reactionQuery(command, args)), {
      compact: session.compactOutput,
    });
  return {
    team: { read: true, run: async () => topic(route('list_team_topics'), args) },
    topics: {
      read: true,
      run: async () => {
        const thread =
          args[0] && !args[0].startsWith('--') ? /** @type {string} */ (args.shift()) : 'thr_team';
        return topic(route('list_topics', thread), args);
      },
    },
    topic: {
      read: true,
      minimum: 1,
      run: async () => topic(route('read_topic', args[0]), args.slice(1)),
    },
    'topic-catch-up': {
      read: true,
      run: async () => {
        if (!recordId(args[0])) throw new Error('Provide a valid topic root message ID.');
        return present(
          request(route('catch_up_topic', args[0]), {
            query: '?' + boundedTopicQuery(command, args.slice(1)) + session.compactQuery,
          }),
        );
      },
    },
    principals: { run: async () => request(route('list_principals')) },
    chats: { read: true, run: async () => listing(route('list_threads'), args) },
    'reaction-updates': { run: reactionFeed },
    get_reaction_updates: { run: reactionFeed },
    inbox: { read: true, run: () => inbox(session) },
    thread: {
      read: true,
      minimum: 1,
      run: async () => present(threadPage(session, args[0], args.slice(1))),
    },
  };
}
