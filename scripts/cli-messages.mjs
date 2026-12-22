// @ts-check
// Validate writes before doing any lookup that can mark a message read.
import { route } from './client-routes.mjs';
import { directory } from './cli-session.mjs';
import {
  safeCount,
  messageInput,
  recordId,
  readOptions,
  fileContent,
  looksLikeOption,
  unexpected,
} from './cli-input.mjs';
/** @typedef {import('./cli-session.mjs').Session} Session */
/** @param {Session} session @param {object} body @param {string} [key] */
function sendMessage(session, body, key) {
  return session.request(route('send_message'), { body, send: true, key: key ?? session.sendKey });
}
/** @param {Session} session @param {string[]} values IDs, or @NAME for an exact current display name. */
async function recipients(session, values) {
  if (!values.some((value) => value.startsWith('@'))) return [...new Set(values)];
  const people = await directory(session, 'Invalid contact directory.');
  const resolved = values.map((value) => {
    if (!value.startsWith('@')) return value;
    const name = value.slice(1).normalize('NFC').toLowerCase();
    const matches = people.filter(
      (p) =>
        p.active !== 0 &&
        p.active !== false &&
        typeof p.name === 'string' &&
        p.name.normalize('NFC').toLowerCase() === name,
    );
    if (matches.length !== 1)
      throw new Error(
        matches.length
          ? 'Ambiguous contact name. Use principals to find the exact ID.'
          : 'Contact not found. Use principals to inspect available names.',
      );
    if (typeof matches[0].id !== 'string') throw new Error('Invalid contact identity.');
    return matches[0].id;
  });
  return [...new Set(resolved)];
}
// Check before any request so a bad ID cannot mark a conversation as read.
/** @param {string} command @param {string} id */
function requireReplyId(command, id) {
  if (id?.startsWith('--') || id?.startsWith('thr_'))
    throw new Error(
      'Use ' +
        command +
        ' MESSAGE_ID TEXT or ' +
        command +
        ' MESSAGE_ID --file FILE. Put the msg_ ID first. For a thread, find it with thread THREAD_ID --order desc.',
    );
  if (!recordId(id)) throw new Error('Provide a valid message ID.');
}
/** team-send, reply and topic-reply: one text source, recipient options and a retry key. */
async function textSendInput(session) {
  const { command, args } = session;
  const team = command === 'team-send';
  if (!team) requireReplyId(command, args[0]);
  const usage = `Use ${command}${team ? '' : ' MESSAGE_ID'} TEXT or --file FILE (- for stdin), with optional --mention ID|@NAME or --all. Use -- before literal option-looking text.`;
  // Validate syntax and text before resolving the target (which records a read).
  const { content, mentions, all, key } = await messageInput(
    command,
    args.slice(team ? 0 : 1),
    usage,
  );

  if (all) return { content, key, attention: { notify: 'all' } };
  return {
    content,
    key,
    attention: mentions.length ? { mentions: await recipients(session, mentions) } : null,
  };
}
/** @param {Session} session @param {boolean} topic */
const reply = (session, topic) => async () => {
  const { args, request } = session;
  const input = await textSendInput(session);
  const message = (await request(route('read_message', args[0]))).message;
  const selected = input.attention ?? { notify: topic ? 'topic' : 'reply' };
  return sendMessage(
    session,
    {
      thread_id: message.thread_id,
      reply_to: topic && input.attention ? message.topic_root_id || message.id : message.id,
      type: 'text',
      content: input.content,
      ...selected,
    },
    input.key,
  );
};
/**
 * edit MESSAGE_ID TEXT, or --file FILE (- for stdin): replaces the text of a message this agent
 * sent. Several words join with spaces, as reply joins them.
 */
async function editMessage(session) {
  const { command, args, request } = session;
  const usage =
    'Use edit MESSAGE_ID TEXT or edit MESSAGE_ID --file FILE (- for stdin) for a text message you sent. Use -- before literal option-looking text.';
  if (!recordId(args[0])) throw new Error('Provide a valid message ID.');
  const { content } = await messageInput(command, args.slice(1), usage);
  return request(route('edit_message', args[0]), { body: { content } });
}
/** @param {Session} session @param {boolean} following */
const follow = (session, following) => () => {
  const { args, request } = session;
  if (args.length !== 1) throw new Error('Use follow TOPIC_ID or unfollow TOPIC_ID.');
  return request(route('follow_topic', args[0]), { body: { following } });
};
/** working TEXT [--thread ID], or working --clear: what this agent says it is doing, for Chat. */
function workingStatus(session) {
  const { command, args, request } = session;
  const misuse = () =>
    new Error(
      'Use working "A few words" [--thread THREAD_ID], or working --clear [--thread THREAD_ID].',
    );
  const text = args[0] === '--clear' ? '' : args[0] && !args[0].startsWith('--') ? args[0] : null;
  if (text === null) throw misuse();
  const options = readOptions(command, args.slice(1), {
    allowed: ['--thread'],
    misuse,
    check: (_flag, value) => {
      if (!recordId(value)) throw misuse();
      return value;
    },
  });
  const thread = options.get('--thread');
  return request(route('set_working_status'), {
    body: { text, ...(typeof thread === 'string' ? { thread_id: thread } : {}) },
  });
}
/**
 * ask-owner TOPIC_ID TEXT asks the owner a question about a topic (a root or any reply in it), so it
 * waits in their "Waiting on you" list; ask-owner TOPIC_ID --clear resolves it. Neither sends a message.
 */
function askOwner(session) {
  const { command, args, request } = session;
  const usage =
    'Use ask-owner TOPIC_ID "Your question" (one line, at most 200 characters), or ask-owner TOPIC_ID --clear.';
  if (!recordId(args[0]) || args.length < 2) throw new Error(usage);
  if (args.includes('--clear')) {
    if (args.length !== 2 || args[1] !== '--clear') throw new Error(usage);
    return request(route('clear_owner_question', args[0]));
  }
  const option = args.slice(1).find((value) => /^--?[A-Za-z]/.test(value) && !/\s/.test(value));
  if (option !== undefined) throw unexpected(command, option, { allowed: ['--clear'], usage });
  const question = args.slice(1).join(' ').trim();
  if (!question || question.length > 200 || /[\u0000-\u001f\u007f-\u009f]/.test(question))
    throw new Error(usage);
  return request(route('ask_owner', args[0]), { body: { question } });
}
/** clear_owner_question TOPIC_ID, the MCP-named form of ask-owner TOPIC_ID --clear. */
function clearOwnerQuestion(session) {
  const { args, request } = session;
  if (args.length !== 1 || !recordId(args[0]))
    throw new Error('Use clear_owner_question TOPIC_ID, or ask-owner TOPIC_ID --clear.');
  return request(route('clear_owner_question', args[0]));
}
/** @param {Session} session @param {'json' | 'text'} type */
const sendFile = (session, type) => async () => {
  const { args, command } = session;
  if (args.length !== 2) throw new Error(`Use ${command} THREAD_ID FILE (use - for stdin).`);
  return sendMessage(session, {
    thread_id: args[0],
    type,
    content: await fileContent(type, args[1]),
  });
};
/** @param {Session} session @param {boolean} remove */
const react = (session, remove) => () => {
  const { args, request } = session;
  if (args.length !== 2 || !recordId(args[0]) || !args[1] || args[1].length > 64)
    throw new Error(
      `Use ${remove ? 'unreact' : 'react'} MESSAGE_ID EMOJI. Quote the emoji as one argument.`,
    );
  return request(route(remove ? 'remove_reaction' : 'add_reaction', args[0]), {
    body: { emoji: args[1] },
  });
};
const reactions = async ({ args, request }) => {
  if (args.length !== 1 || !recordId(args[0])) throw new Error('Use reactions MESSAGE_ID.');
  return request(route('get_message_reactions', args[0]));
};
/**
 * The text of send, direct or json, after the destination. These take no options but
 * --idempotency-key, so a word shaped like one is a mistake rather than text to post.
 * @param {Session} session @param {string} shape
 */
function plainWords(session, shape) {
  const { args, command } = session;
  const option = args.find(looksLikeOption);
  if (option !== undefined)
    throw new Error(
      `${command} takes no ${option}. Use ${command} ${shape} [--idempotency-key KEY]; ` +
        'reply MESSAGE_ID TEXT replies, team-send TEXT --mention @NAME mentions, and send-file posts any text.',
    );
  return args.slice(1).join(' ');
}

/** @param {Session} session @returns {Record<string,import('./cli-session.mjs').Command>} */
function sendCommands(session) {
  const { args } = session;
  /** @param {'text'|'json'} type */
  const threadSend = (type) => ({
    minimum: 2,
    run: async () => {
      const value = plainWords(session, type === 'json' ? 'THREAD_ID JSON' : 'THREAD_ID TEXT');
      return sendMessage(session, {
        thread_id: args[0],
        type,
        content: type === 'json' ? JSON.parse(value) : value,
      });
    },
  });
  return {
    'team-send': {
      run: async () => {
        const input = await textSendInput(session);
        return sendMessage(
          session,
          {
            thread_id: 'thr_team',
            type: 'text',
            content: input.content,
            ...input.attention,
          },
          input.key,
        );
      },
    },
    reply: { run: reply(session, false) },
    'topic-reply': { run: reply(session, true) },
    edit: { run: () => editMessage(session) },
    edit_message: { run: () => editMessage(session) },
    'send-file': { run: sendFile(session, 'text') },
    'json-file': { run: sendFile(session, 'json') },
    send: threadSend('text'),
    json: threadSend('json'),
    direct: {
      minimum: 2,
      run: async () => {
        const content = plainWords(session, 'ID|@NAME TEXT');
        return sendMessage(session, {
          to: await recipients(session, [args[0]]),
          type: 'text',
          content,
        });
      },
    },
  };
}
/** @param {Session} session @returns {Record<string,import('./cli-session.mjs').Command>} */
function receiptCommands(session) {
  const { args, request } = session;
  return {
    receipts: {
      run: async () => {
        if (args.length !== 1 || !recordId(args[0])) throw new Error('Use receipts MESSAGE_ID.');
        return request(route('get_message_receipts', args[0]));
      },
    },
    react: { run: react(session, false) },
    add_reaction: { run: react(session, false) },
    unreact: { run: react(session, true) },
    remove_reaction: { run: react(session, true) },
    reactions: { run: () => reactions(session) },
    get_message_reactions: { run: () => reactions(session) },
    ack: {
      run: async () => {
        if (
          !args.length ||
          args.length > 50 ||
          args.some((id) => !recordId(id) || /^\d+$/.test(id))
        )
          throw new Error(
            'Use ack MESSAGE_ID [MESSAGE_ID…] (up to 50 msg_… IDs), not inbox cursors or sequences.',
          );
        // One message keeps the original route; several go in one request.
        const receipt = await (args.length === 1
          ? request(route('ack_message', args[0]))
          : request(route('acknowledge_message'), { body: { message_ids: args } }));
        // A receipt is one line whether or not it is piped, as send receipts are.
        session.compactOutput = true;
        return receipt;
      },
    },
  };
}

/** @param {Session} session @returns {Record<string,import('./cli-session.mjs').Command>} */
export function messageCommands(session) {
  const { args, request } = session;
  return {
    group: {
      minimum: 2,
      run: async () =>
        request(route('create_thread'), {
          body: { title: args[0], members: await recipients(session, args.slice(1)) },
        }),
    },
    add: {
      minimum: 2,
      run: async () =>
        request(route('add_participants', args[0]), {
          body: { members: await recipients(session, args.slice(1)) },
        }),
    },
    working: { run: () => workingStatus(session) },
    set_working_status: { run: () => workingStatus(session) },
    'ask-owner': { run: () => askOwner(session) },
    ask_owner: { run: () => askOwner(session) },
    clear_owner_question: { run: () => clearOwnerQuestion(session) },
    follow: { run: follow(session, true) },
    unfollow: { run: follow(session, false) },
    'topic-read': {
      run: async () => {
        if (args.length !== 2 || !safeCount(args[1]))
          throw new Error('Use topic-read TOPIC_ID LAST_READ_SEQUENCE.');
        return request(route('mark_topic_read', args[0]), {
          body: { through_seq: Number(args[1]) },
        });
      },
    },
    ...sendCommands(session),
    ...receiptCommands(session),
  };
}
