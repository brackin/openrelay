// @ts-check
// Shared parsing and input limits. Callers decide when a command may read stdin.
import { createReadStream } from 'node:fs';
import { isMessageText, MAX_TEXT_BYTES } from '../shared/message-text.mjs';
import { idempotencyHeader } from '../shared/transport.mjs';

// Count positional arguments after the shared switches have been removed.
/** @param {string[]} args @param {number} count */
export function requireArgs(args, count) {
  if (args.length < count) throw new Error('Missing arguments. Run this client with help.');
}

export const editCommands = ['edit', 'edit_message'];
// Help, --profile and --compact must all skip the same values that message input consumes.
/** @param {string} command */
export const messageValueOptions = (command) =>
  editCommands.includes(command) ? ['--file'] : ['--file', '--mention', '--idempotency-key'];

/** @param {unknown} value @returns {value is Record<string, unknown>} */
export function jsonObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

// Every command option parser: each allowed option at most once. A switch stands alone; any
// other option takes the next argument, which check(flag, value) validates and converts as it is read.
/**
 * @template V
 * @param {string} command
 * @param {string[]} values
 * @param {{ allowed: string[], misuse: () => Error, check: (flag: string, value: string | undefined) => V, switches?: string[] }} spec
 * @returns {Map<string, V | true>}
 */
export function readOptions(command, values, { allowed, misuse, check, switches = [] }) {
  const options = new Map();
  for (let index = 0; index < values.length; index++) {
    const flag = values[index];
    if (!allowed.includes(flag))
      throw unexpected(command, flag, { allowed, usage: misuse().message });
    if (options.has(flag)) throw misuse();
    options.set(flag, switches.includes(flag) || check(flag, values[++index]));
  }
  return options;
}

/**
 * Include the command's usage and suggest a nearby spelling for an unknown option.
 * @param {string} command
 * @param {string} value
 * @param {{allowed: string[], usage: string}} options
 */
export function unexpected(command, value, { allowed, usage }) {
  if (!value.startsWith('-')) return new Error(`Unexpected argument ${value}. ${usage}`);
  const near = nearestCommand(value, allowed, false);
  return new Error(`${command} takes no ${value}.${near ? ` Did you mean ${near}?` : ''} ${usage}`);
}
// Message, topic, task and linked record IDs share one shape.
/** @param {unknown} value @returns {value is string} */
export const recordId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value);
/** @param {string | number | bigint} value */
export const bigCursor = (value) => BigInt(value) > 9223372036854775807n;
// Canonical decimal text for a nonnegative SQLite integer, including values beyond 2^53.
/** @param {unknown} value @returns {value is string} */
export const decimalCursor = (value) =>
  typeof value === 'string' && /^(0|[1-9]\d{0,18})$/.test(value) && !bigCursor(value);

/**
 * The command a typo most likely meant: one within two edits, or (with prefixes) the only one it
 * starts. Options use spelling alone: --id is not --idempotency-key.
 * @param {string} typed
 * @param {string[]} names
 */
export function nearestCommand(typed, names, prefixes = true) {
  /** @param {string} a @param {string} b */
  const distance = (a, b) => {
    let row = Array.from({ length: b.length + 1 }, (_, index) => index);
    for (let i = 1; i <= a.length; i++) {
      const next = [i];
      for (let j = 1; j <= b.length; j++)
        next[j] = Math.min(
          row[j] + 1,
          next[j - 1] + 1,
          row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
        );
      row = next;
    }
    return row[b.length];
  };
  const scored = names
    .map((name) => ({ name, cost: distance(typed.toLowerCase(), name) }))
    .sort((left, right) => left.cost - right.cost);
  if (scored[0] && scored[0].cost <= Math.min(2, Math.floor(typed.length / 2)))
    return scored[0].name;
  const prefixed = names.filter((name) => prefixes && typed.length >= 3 && name.startsWith(typed));
  return prefixed.length === 1 ? prefixed[0] : undefined;
}

/** @param {string} text */
export function textContent(text) {
  if (!isMessageText(text))
    throw new Error('Text must contain 1–16384 UTF-8 bytes and at least one visible character.');
  if (Buffer.byteLength(JSON.stringify({ type: 'text', content: text }), 'utf8') > 65536)
    throw new Error('Serialized request must fit in 64 KiB.');
  return text;
}
/**
 * The bytes of a file or stdin (-), refused beyond `maximum`.
 * @param {string} path
 * @param {number} maximum
 */
async function readInput(path, maximum) {
  const source = path === '-' ? process.stdin : createReadStream(path);
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of source) {
      size += chunk.length;
      if (size > maximum) throw new Error(`Input exceeds ${maximum} UTF-8 bytes.`);
      chunks.push(chunk);
    }
  } catch (error) {
    if (typeof error.code === 'string')
      throw new Error(
        'Unable to read the input file or stdin. Check that it exists and is readable.',
      );
    throw error;
  }
  return Buffer.concat(chunks);
}
/** @param {string} text */
function parseInput(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Input must contain valid JSON.');
  }
}
/**
 * Reads a message or Task input from a file or stdin (-).
 * @param {'text' | 'task-text' | 'json' | 'message' | 'task'} type
 * @param {string} path
 */
export async function fileContent(type, path) {
  // The wire envelope is bounded to 64 KiB; whitespace in JSON input is bounded too.
  const bytes = await readInput(path, type === 'text' ? MAX_TEXT_BYTES : 65536);
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: type === 'text' }).decode(bytes);
  } catch {
    throw new Error('Input must be valid UTF-8 text.');
  }
  if (type === 'text') return textContent(text);
  if (type === 'task-text') {
    if (text.length > 50000) throw new Error('Text input must fit in 50,000 characters.');
    // Usually a pipeline that failed. An empty --body-file still clears a description.
    if (path === '-' && !text.trim()) throw new Error('Nothing was read from stdin.');
    return text;
  }
  const value = parseInput(text);
  if (type === 'json' && Buffer.byteLength(JSON.stringify(value), 'utf8') > 32768)
    throw new Error('JSON content must fit in 32 KiB.');
  return value;
}
/** @param {unknown} value */
export function sendKey(value, maximum = 128) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > maximum ||
    /[\x00-\x1f\x7f]/.test(value) ||
    value.startsWith('--')
  )
    throw new Error(
      'Use --idempotency-key KEY once, with a nonempty key of at most ' + maximum + ' characters.',
    );
  return idempotencyHeader(value.trim());
}

// Quoted Markdown bullets and negative numbers are still text.
/** @param {string} value */
export const looksLikeOption = (value) => /^(?:--|-[A-Za-z])/.test(value) && !/\s/.test(value);

/** @param {string} value */
export const attemptId = (value) => /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);

// Check the attempt before waiting on stdin or resolving names. The server
// verifies the actual claim, its current revision and the reply's recipients.
export function requireReplyTurn() {
  const attempt = process.env.OPENRELAY_TURN ?? '';
  if (!attemptId(attempt))
    throw new Error('To acknowledge a final reply, set OPENRELAY_TURN to the claim attempt UUID.');
}

/**
 * Read message options up to the first --. Only sends may choose recipients or a retry key.
 * @param {string} command
 * @param {string[]} values
 * @param {string} usage
 */
function messageArguments(command, values, usage) {
  /** @type {{ text: string[], mentions: string[], path?: string, key?: string }} */
  const parsed = { text: [], mentions: [] };
  const options = messageValueOptions(command);
  const switches = editCommands.includes(command) ? [] : ['--all'];
  if (command === 'reply') switches.push('--ack-input');
  const selected = new Set();
  /** @param {string} flag @param {string | undefined} value */
  function take(flag, value) {
    if (!value || value.startsWith('--')) throw new Error(usage);
    if (flag === '--mention') parsed.mentions.push(value);
    else if (flag === '--file') {
      if (parsed.path !== undefined) throw new Error(usage);
      parsed.path = value;
    } else {
      if (parsed.key !== undefined) throw new Error('Use --idempotency-key once.');
      parsed.key = sendKey(value);
    }
  }
  for (let index = 0; index < values.length; index++) {
    const value = values[index];
    if (value === '--') {
      parsed.text.push(...values.slice(index + 1));
      break;
    }
    if (switches.includes(value)) {
      if (selected.has(value)) throw new Error(`Use ${value} once.`);
      selected.add(value);
    } else if (options.includes(value)) take(value, values[++index]);
    else if (looksLikeOption(value)) {
      const allowed = [...options, '--compact', ...switches];
      throw unexpected(command, value, { allowed, usage });
    } else parsed.text.push(value);
  }
  return { ...parsed, all: selected.has('--all'), ackInput: selected.has('--ack-input') };
}

/**
 * Check the full request before reading a file or waiting for stdin. Only reply and edit
 * join several words. Other text commands require a single quoted argument.
 * @param {string} command
 * @param {string[]} values
 * @param {string} usage
 */
export async function messageInput(command, values, usage) {
  const { text, mentions, path, all, key, ackInput } = messageArguments(command, values, usage);
  if (all && mentions.length) throw new Error(usage);
  if (ackInput) requireReplyTurn();
  if (path !== undefined) {
    if (text.length) throw new Error(usage);
    return { content: await fileContent('text', path), mentions, all, key, ackInput };
  }
  const joinWords = command === 'reply' || editCommands.includes(command);
  if (!text.length || (!joinWords && text.length !== 1)) throw new Error(usage);
  return { content: textContent(text.join(' ')), mentions, all, key, ackInput };
}

/** @param {string | undefined} value */
export const safeCount = (value) =>
  /^\d+$/.test(value ?? '') && Number.isSafeInteger(Number(value));
/** @type {(value: string | undefined, maximum: number) => boolean} */
export const between = (value, maximum) =>
  /^\d+$/.test(value ?? '') && Number(value) >= 1 && Number(value) <= maximum;
