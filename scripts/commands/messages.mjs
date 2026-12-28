// @ts-check
// Validate writes before doing any lookup that can mark a message read.
import { scheduler } from 'node:timers/promises';
import { route } from '../shared/routes.mjs';
import {
  safeCount,
  requireArgs,
  requireReplyTurn,
  messageInput,
  recordId,
  readOptions,
  fileContent,
  jsonObject,
  looksLikeOption,
  unexpected,
} from './input.mjs';
/** @typedef {import('./session.mjs').Session} Session */
/** @param {Session} session @param {Record<string,unknown>} body @param {string} [key] */
async function sendMessage(session, body, key) {
  const result = await session.request(route('send_message'), {
    body,
    send: true,
    key: key ?? session.sendKey,
  });
  if (body.acknowledge_input !== undefined && result?.acknowledged_input !== body.acknowledge_input)
    throw Object.assign(
      new Error(
        'The reply may be saved but Relay did not confirm the requested ACK. Check the conversation before using ack MESSAGE_ID with the same OPENRELAY_TURN. Do not send another reply.',
      ),
      { code: 'ack_unconfirmed' },
    );
  return result;
}
/** @param {Session} session @param {import('../shared/routes.mjs').Target} target */
async function routingLookup(session, target) {
  const result = await session.request(target);
  // Node's fetch returns the socket to its pool on the next event-loop turn.
  // Let the following lookup or send reuse the connection and TLS handshake.
  await scheduler.yield();
  return result;
}
/** @param {string} name */
const nameKey = (name) => name.normalize('NFC').toLowerCase();
/** @param {Session} session @param {string[]} values IDs, or @NAME for an exact current display name. */
async function recipients(session, values) {
  if (!values.some((value) => value.startsWith('@'))) return [...new Set(values)];
  /** @type {{items: {id:string, name:string, active?:number|boolean}[]}} */
  const { items } = await routingLookup(session, route('list_principals'));
  if (!Array.isArray(items)) throw new Error('Invalid contact directory.');
  const active = items.filter(
    (p) => p.active !== 0 && p.active !== false && typeof p.name === 'string',
  );
  const byName = Map.groupBy(active, (p) => nameKey(p.name));
  const resolved = values.map((value) => {
    if (!value.startsWith('@')) return value;
    const matches = byName.get(nameKey(value.slice(1))) ?? [];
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
/** @param {Session} session @param {boolean} all @param {string[]} mentions */
async function resolveAttention(session, all, mentions) {
  if (all) return { notify: 'all' };
  return mentions.length ? { mentions: await recipients(session, mentions) } : null;
}
/** @param {Session} session @param {boolean} ackInput @param {boolean} root */
async function replyAddress(session, ackInput, root) {
  const [id] = session.args;
  // A final answer targets the exact claimed message. Relay resolves the
  // conversation in the send, without an extra body retrieval or ACK call.
  if (ackInput) return { reply_to: id, acknowledge_input: id };
  const message = (await routingLookup(session, route('read_message', id))).message;
  return {
    thread_id: message.thread_id,
    reply_to: root ? message.topic_root_id || message.id : message.id,
  };
}
/** team-send, reply and topic-reply: one text source, recipient options and a retry key.
 * @param {Session} session
 */
async function sendText(session) {
  const { command, args } = session;
  const team = command === 'team-send';
  if (!team) requireReplyId(command, args[0]);
  const usage = `Use ${command}${team ? '' : ' MESSAGE_ID'} TEXT or --file FILE (- for stdin), with optional --mention ID|@NAME or --all. Use -- before literal option-looking text.`;
  // Validate syntax and text before resolving the target (which records a read).
  const { content, mentions, all, key, ackInput } = await messageInput(
    command,
    args.slice(team ? 0 : 1),
    usage,
  );

  const attention = await resolveAttention(session, all, mentions);
  if (team)
    return sendMessage(
      session,
      { thread_id: 'thr_team', type: 'text', content, ...attention },
      key,
    );

  const topic = command === 'topic-reply';
  const selected = attention ?? { notify: topic ? 'topic' : 'reply' };
  const address = await replyAddress(session, ackInput, topic && attention !== null);
  return sendMessage(session, { ...address, type: 'text', content, ...selected }, key);
}
/**
 * edit MESSAGE_ID TEXT, or --file FILE (- for stdin): replaces the text of a message this agent
 * sent. Several words join with spaces, as reply joins them.
 * @param {Session} session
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
function follow(session, following) {
  const { args, request } = session;
  if (args.length !== 1) throw new Error('Use follow TOPIC_ID or unfollow TOPIC_ID.');
  return request(route('follow_topic', args[0]), { body: { following } });
}
/** working TEXT [--thread ID], or working --clear: what this agent says it is doing, for Chat.
 * @param {Session} session
 */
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
      if (!recordId(value) || value?.startsWith('--')) throw misuse();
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
 * @param {Session} session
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
/** clear_owner_question TOPIC_ID, the MCP-named form of ask-owner TOPIC_ID --clear.
 * @param {Session} session
 */
function clearOwnerQuestion(session) {
  const { args, request } = session;
  if (args.length !== 1 || !recordId(args[0]))
    throw new Error('Use clear_owner_question TOPIC_ID, or ask-owner TOPIC_ID --clear.');
  return request(route('clear_owner_question', args[0]));
}
/** @param {Session} session @param {'json' | 'text'} type */
async function sendFile(session, type) {
  const { args, command } = session;
  if (args.length !== 2) throw new Error(`Use ${command} THREAD_ID FILE (use - for stdin).`);
  return sendMessage(session, {
    thread_id: args[0],
    type,
    content: await fileContent(type, args[1]),
  });
}
// Unlike json-file, the input is the whole HTTP request. Leave routing and content
// validation to the same operation that handles every send.
/** @param {Session} session */
async function sendEnvelope(session) {
  const [path] = session.args;
  if (session.args.length !== 1 || !path || looksLikeOption(path))
    throw new Error('Use send-message FILE (- for stdin). Prefix option-looking filenames with ./');
  const body = await fileContent('message', path);
  if (!jsonObject(body)) throw new Error('The message body must be a JSON object.');
  if (Object.hasOwn(body, 'idempotency_key'))
    throw new Error('Remove idempotency_key from the message body and use --idempotency-key KEY.');
  if (body.acknowledge_input !== undefined) {
    requireReplyTurn();
    if (!recordId(body.acknowledge_input) || body.acknowledge_input !== body.reply_to)
      throw new Error('Set acknowledge_input to the exact reply_to message ID.');
  }
  return sendMessage(session, body);
}
/** @param {Session} session */
function react({ command, args, request }) {
  const remove = command === 'unreact' || command === 'remove_reaction';
  if (args.length !== 2 || !recordId(args[0]) || !args[1] || args[1].length > 64)
    throw new Error(
      `Use ${remove ? 'unreact' : 'react'} MESSAGE_ID EMOJI. Quote the emoji as one argument.`,
    );
  return request(route(remove ? 'remove_reaction' : 'add_reaction', args[0]), {
    body: { emoji: args[1] },
  });
}
/** @param {Session} session */
function reactions({ args, request }) {
  if (args.length !== 1 || !recordId(args[0])) throw new Error('Use reactions MESSAGE_ID.');
  return request(route('get_message_reactions', args[0]));
}
/**
 * The text of send, direct or json, after the destination. These take no options but
 * --idempotency-key, so a word shaped like one is a mistake rather than text to post.
 * @param {Session} session @param {string} shape
 */
function plainWords(session, shape) {
  const { args, command } = session;
  requireArgs(args, 2);
  const option = args.find(looksLikeOption);
  if (option !== undefined)
    throw new Error(
      `${command} takes no ${option}. Use ${command} ${shape} [--idempotency-key KEY]; ` +
        'reply MESSAGE_ID TEXT replies, team-send TEXT --mention @NAME mentions, and send-file posts any text.',
    );
  return args.slice(1).join(' ');
}

/** @param {Session} session */
async function changeGroup(session) {
  const { args, request } = session;
  requireArgs(args, 2);
  const members = await recipients(session, args.slice(1));
  return session.command === 'group'
    ? request(route('create_thread'), {
        send: true,
        key: session.sendKey,
        body: { title: args[0], members },
      })
    : request(route('add_participants', args[0]), { body: { members } });
}
/** @param {Session} session */
function threadSend(session) {
  const { args } = session;
  const json = session.command === 'json';
  const value = plainWords(session, json ? 'THREAD_ID JSON' : 'THREAD_ID TEXT');
  return sendMessage(session, {
    thread_id: args[0],
    type: json ? 'json' : 'text',
    content: json ? JSON.parse(value) : value,
  });
}

/** @param {Session} session */
async function acknowledge(session) {
  const { args, request } = session;
  if (!args.length || args.length > 50 || args.some((id) => !recordId(id) || /^\d+$/.test(id)))
    throw new Error(
      'Use ack MESSAGE_ID [MESSAGE_ID…] (up to 50 msg_… IDs), not inbox cursors or sequences.',
    );
  // One message keeps the original route; several go in one request.
  const receipt = await (args.length === 1
    ? request(route('ack_message', args[0]))
    : request(route('acknowledge_message'), { body: { message_ids: args } }));
  if (receipt.not_delivered?.length)
    console.warn(
      JSON.stringify({ code: 'ack_partial', not_delivered: receipt.not_delivered.length }),
    );
  // A receipt is one line whether or not it is piped, as send receipts are.
  session.compactOutput = true;
  return receipt;
}

/** @type {Record<string, import('./session.mjs').Command>} */
export const messageCommands = {
  group: changeGroup,
  add: changeGroup,
  working: workingStatus,
  set_working_status: workingStatus,
  'ask-owner': askOwner,
  ask_owner: askOwner,
  clear_owner_question: clearOwnerQuestion,
  follow: (session) => follow(session, true),
  unfollow: (session) => follow(session, false),
  'topic-read'({ args, request }) {
    if (args.length !== 2 || !safeCount(args[1]))
      throw new Error('Use topic-read TOPIC_ID LAST_READ_SEQUENCE.');
    return request(route('mark_topic_read', args[0]), {
      body: { through_seq: Number(args[1]) },
    });
  },

  'team-send': sendText,
  reply: sendText,
  'topic-reply': sendText,
  edit: editMessage,
  edit_message: editMessage,
  'send-file': (session) => sendFile(session, 'text'),
  'json-file': (session) => sendFile(session, 'json'),
  'send-message': sendEnvelope,
  send: threadSend,
  json: threadSend,
  async direct(session) {
    const content = plainWords(session, 'ID|@NAME TEXT');
    return sendMessage(session, {
      to: await recipients(session, [session.args[0]]),
      type: 'text',
      content,
    });
  },
  receipts({ args, request }) {
    /** @param {unknown} id */
    const valid = (id) => recordId(id) && !id.startsWith('--');
    if (args[0] === '--thread') {
      const [, thread, ...ids] = args;
      if (!valid(thread) || !ids.length || ids.length > 50 || !ids.every(valid))
        throw new Error('Use receipts --thread THREAD_ID MESSAGE_ID [ID…] with up to 50 IDs.');
      return request(route('get_thread_receipts', thread), {
        query: '?message_ids=' + ids.join(','),
      });
    }
    if (args.length !== 1 || !valid(args[0])) throw new Error('Use receipts MESSAGE_ID.');
    return request(route('get_message_receipts', args[0]));
  },

  react,
  add_reaction: react,
  unreact: react,
  remove_reaction: react,
  reactions,
  get_message_reactions: reactions,
  ack: acknowledge,
};
