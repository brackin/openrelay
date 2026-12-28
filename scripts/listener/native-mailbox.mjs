// @ts-check
// Native receiver mailbox drain: under a lease, runs each message through the engine, then
// sends and ACKs.
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { requestJSON, instanceApi } from '../shared/transport.mjs';
import { readState, writeState } from '../shared/private-state.mjs';
import { isMessageText } from '../shared/message-text.mjs';
import { MESSAGE_ONLY_INBOX, route } from '../shared/routes.mjs';
import { InterruptedTurn } from './native-peer.mjs';

/**
 * What a native drain adds to the check result.
 * @typedef {{ model_started: boolean, acknowledged: number, model_finished_at: string | undefined, pending_after: false }} NativeDrain
 */
/** @import {NativeInput, Progress} from './native-runtime.mjs' */
/**
 * @typedef {ReturnType<typeof instanceApi>} InstanceCall
 * @typedef {NativeInput['message'] & {sender_id:string, mentions?:string[], revision?:number}} Message
 * @typedef {Pick<NativeInput,'recipientName'|'coordination'>} Context
 * @typedef {{items: Message[], next_cursor:string, has_more:boolean, context?:{principal?:{id:string,name?:string}, coordination?:Context['coordination']}}} Inbox
 * @typedef {Progress & {message_id?:string, thread_id:string, url:string, principal_id:string,
 *   attempt?:string, reserving?:boolean, content?:string|null, reply_mentions?:string[], reply_notify?:string}} Receipt
 */
/**
 * Holds the identity's receiver lease, renewing it every 30 seconds; losing it closes the engine.
 * @param {InstanceCall} call
 * @param {import('./native-runtime.mjs').NativeRuntime} engine
 */
async function holdLease(call, engine) {
  const holder = randomUUID();
  /** @type {{fence:string}} */
  let held;
  const lost = new AbortController();
  /** @type {string | undefined} */
  let working;
  /** @type {Promise<void> | null | undefined} */ let renewal;
  const renew = async () => {
    const value = await call(route('take_receiver_lease'), {
      body: { holder, working_message_id: working },
      headers: held ? { 'X-OpenRelay-Receiver': held.fence } : {},
    });
    if (
      value.acquired !== true ||
      typeof value.fence !== 'string' ||
      !value.fence ||
      (held && held.fence !== value.fence)
    )
      throw Error('Another receiver owns this identity.');
    return value;
  };
  held = await renew();
  const timer = setInterval(() => {
    if (!renewal)
      renewal = renew()
        .catch(() => {
          clearInterval(timer);
          lost.abort(Error('Receiver lost its lease; inputs remain pending.'));
          return engine.close();
        })
        .finally(() => (renewal = null));
  }, 30000);
  return {
    /** @type {string} */
    fence: held.fence,
    signal: engine.signal ? AbortSignal.any([engine.signal, lost.signal]) : lost.signal,
    /** @param {string | undefined} id */
    setWorking: (id) => {
      working = id;
    },
    /** Stops renewing, waits for a renewal under way, then releases the lease. */
    async release() {
      clearInterval(timer);
      await renewal;
      await call(route('release_receiver_lease'), {
        body: { holder, fence: held.fence },
      }).catch(() => {});
    },
  };
}
/**
 * A drain under a lease: the instance, where results are saved, the engine, the lease fence
 * header, and whether the receiver stopped or lost its lease.
 * @typedef {{ call: InstanceCall, identity: import('./native-runtime.mjs').Identity, root: string,
 *   setWorking: (id: string | undefined) => void,
 *   engine: import('./native-runtime.mjs').NativeRuntime, headers: Record<string, string>, signal: AbortSignal }} Drain
 */
/** @type {(root: string, message: Message) => string} */
const receiptPath = (root, message) => join(root, 'receipts', message.id + '.json');
/**
 * A message's saved result, which must belong to this connection and the message's thread.
 * @returns {Promise<Receipt | null>}
 * @param {Drain} drain
 * @param {Message} message
 */
async function savedReceipt({ root, identity }, message) {
  const receipt = await readState(receiptPath(root, message));
  if (
    receipt &&
    (receipt.principal_id !== identity.principal_id ||
      receipt.url !== identity.url ||
      receipt.thread_id !== message.thread_id ||
      (receipt.message_id !== undefined && receipt.message_id !== message.id))
  )
    throw Error('Saved result belongs to another connection.');
  return receipt;
}
// Some hosts include a draft followed by the final decision on its own line.
// Never publish the discarded draft. An inline mention is ordinary message text.
/** @param {string} text */
function nativeReply(text) {
  const last = text.trimEnd().split('\n').at(-1)?.trim();
  return last === '[openrelay:no-reply]' ? null : text;
}
/**
 * Runs the engine on a message once: its queued receipt is saved before the turn and its
 * result after, so a retry never reruns tools.
 * @param {Drain} drain
 * @param {Message} message
 * @param {{receipt:Receipt,context:Context,fresh:boolean}} input The durable claim and verified wake context.
 */
async function runMessage(drain, message, { receipt, context, fresh }) {
  const { root, call, engine, setWorking, signal } = drain;
  const path = receiptPath(root, message);
  const { attempt } = receipt;
  const checkpoint = {
    ...receipt,
    /** @param {Progress} patch */
    save: async (patch) => {
      Object.assign(receipt, patch);
      await writeState(path, receipt);
    },
  };
  const { thread } = await call(route('read_thread', message.thread_id), {
    query: '?metadata_only=1',
    signal,
  });
  signal.throwIfAborted();
  // The input could have been settled or edited while loading the thread.
  if ((await claim(drain, message, { attempt, action: 'resume' })) !== 'claimed')
    throw new InterruptedTurn();
  signal.throwIfAborted();
  setWorking(message.id);
  let text;
  try {
    text = await engine.run({ message, thread, checkpoint, fresh, signal, ...context });
  } finally {
    setWorking(undefined);
  }
  if (!isMessageText(text)) throw new InterruptedTurn();
  const completed = {
    ...receipt,
    phase: 'completed',
    content: nativeReply(text),
    reply_notify: 'reply',
    completed_at: new Date().toISOString(),
  };
  await writeState(path, completed);
  return completed;
}
/**
 * Sends a completed result (unless it is no reply), ACKs the message and records the ACK.
 * @param {Drain} drain
 * @param {Message} message
 * @param {Receipt} receipt
 */
async function deliver({ root, call, headers, signal }, message, receipt) {
  // Older receivers could save an invisible answer that the server can never send.
  if (receipt.content !== null && !isMessageText(receipt.content)) throw new InterruptedTurn();
  // Keep the saved audience on retries, including results completed by older clients.
  const mentions = receipt.reply_mentions ?? (message.mentions?.length ? [message.sender_id] : []);
  if (receipt.content !== null)
    await call(route('send_message'), {
      send: true,
      signal,
      idempotencyKey: 'native-reply-' + message.id,
      headers,
      body: {
        thread_id: message.thread_id,
        type: 'text',
        content: receipt.content,
        reply_to: message.id,
        ...(receipt.reply_notify === 'reply'
          ? { notify: 'reply' }
          : mentions.length
            ? { mentions }
            : {}),
      },
    });
  await call(route('ack_message', message.id), { headers, signal });
  receipt.phase = 'acked';
  await writeState(receiptPath(root, message), receipt);
}
/** @type {(message: Message) => boolean} */
const validIdentity = (message) =>
  /^msg_[A-Za-z0-9_]+$/.test(message.id || '') &&
  /^thr_[A-Za-z0-9_]+$/.test(message.thread_id || '');
/**
 * @param {Drain} drain
 * @param {Message} message
 * @param {{attempt:string|undefined, action:'claim'|'resume'}} request
 */
async function claim(drain, message, { attempt, action }) {
  const { items } = await drain.call(route('claim_delivery'), {
    headers: drain.headers,
    signal: drain.signal,
    body: {
      attempt,
      action,
      messages: [{ message_id: message.id, revision: message.revision ?? 0 }],
    },
  });
  return items[0]?.state;
}
/** @param {Drain} drain @param {Message} message */
async function reserveMessage(drain, message) {
  const saved = await savedReceipt(drain, message);
  const path = receiptPath(drain.root, message);
  /** @type {Receipt} */
  const receipt = saved ?? {
    message_id: message.id,
    thread_id: message.thread_id,
    url: drain.identity.url,
    principal_id: drain.identity.principal_id,
    phase: 'queued',
  };
  // Persist the proof before even the reservation request. If its response is
  // lost, a restart can prove ownership without treating a busy claim as success.
  if (!receipt.attempt) {
    receipt.attempt = randomUUID();
    receipt.reserving = true;
    await writeState(path, receipt, { createOnly: !saved });
  }
  const { attempt } = receipt;
  let state = await claim(drain, message, {
    attempt,
    action: receipt.reserving ? 'claim' : 'resume',
  });
  if (state === 'busy' && saved?.reserving)
    state = await claim(drain, message, { attempt, action: 'resume' });
  const turn = {
    ...drain,
    headers: { ...drain.headers, 'X-OpenRelay-Turn': attempt, 'X-OpenRelay-Input': message.id },
  };
  return { turn, receipt, state, saved };
}
/** @param {Drain} turn @param {Message} message @param {Receipt | null} saved */
async function replayReply(turn, message, saved) {
  // An arbitrary linked post can be a progress update. Replaying a saved
  // final answer proves its exact request digest before we acknowledge it.
  if (saved?.phase !== 'completed' || !isMessageText(saved.content)) throw new InterruptedTurn();
  await deliver(turn, message, saved);
  return false;
}
/**
 * Handles one pending message: runs it unless its result was saved, then delivers it.
 * Returns whether it ran a model turn.
 * @param {Context} context
 * @param {Drain} drain
 * @param {Message} message
 */
async function processMessage(drain, message, context) {
  drain.signal.throwIfAborted();
  if (!validIdentity(message)) throw Error('Invalid message identity.');
  const { turn, receipt, state, saved } = await reserveMessage(drain, message);
  if (state === 'replied') return replayReply(turn, message, saved);
  if (state === 'handled' || state === 'limited') return undefined;
  if (state !== 'claimed') throw new InterruptedTurn();
  if (receipt.reserving) {
    delete receipt.reserving;
    await writeState(receiptPath(drain.root, message), receipt);
  }
  const run = receipt.phase !== 'completed' && receipt.phase !== 'acked';
  const result = run
    ? await runMessage(turn, message, { receipt, context, fresh: !saved })
    : receipt;
  drain.signal.throwIfAborted();
  await deliver(turn, message, result);
  return run;
}
/** @param {unknown} cursor @param {string} after */
const advanced = (cursor, after) =>
  typeof cursor === 'string' && /^[0-9]{1,19}$/.test(cursor) && BigInt(cursor) > BigInt(after);
/** @param {Inbox} page @param {string} id @param {string} after */
function mailboxContext(page, id, after) {
  if (
    !Array.isArray(page.items) ||
    (page.items.length ? !advanced(page.next_cursor, after) : page.has_more)
  )
    throw Error('Invalid pending mailbox page.');
  if (page.context && page.context.principal?.id !== id)
    throw Error('Mailbox identity changed. Messages remain pending.');
  return { recipientName: page.context?.principal?.name, coordination: page.context?.coordination };
}
/**
 * Processes pending pages until one is empty or the receiver stops. A message whose turn was
 * interrupted stays pending without holding up the others, and is reported at the end.
 * @param {Drain} drain
 * @returns {Promise<NativeDrain>}
 */
async function drainMailbox(drain) {
  /** @type {string[]} */
  const interrupted = [];
  let processed = 0,
    modelTurns = 0,
    after = '0',
    more = true;
  while (more) {
    drain.signal.throwIfAborted();
    // Historical quiet FYIs remain readable during active tasks, without starting
    // automatic model turns when a new addressed message wakes this receiver.
    /** @type {Inbox} */
    const page = await drain.call(route('check_inbox'), {
      query: `?after=${after}&limit=20&attention_only=1&include_context=1` + MESSAGE_ONLY_INBOX,
      signal: drain.signal,
    });
    const context = mailboxContext(page, drain.identity.principal_id, after);
    for (const message of page.items) {
      const ran = await processMessage(drain, message, context).catch((error) => {
        if (
          error instanceof InterruptedTurn ||
          [
            'idempotency_conflict',
            'delivery_changed',
            'thread_closed',
            'audience_changed',
            'reply_destination_mismatch',
            'choose_recipients',
          ].includes(error.code)
        )
          return null;
        throw error;
      });
      if (ran === null) interrupted.push(message.id);
      else if (ran !== undefined) processed++;
      if (ran) modelTurns++;
    }
    after = page.next_cursor;
    more = page.items.length > 0;
  }
  if (interrupted.length)
    throw new InterruptedTurn(
      `Interrupted deliveries ${interrupted.join(', ')}. Review the input, reply and any external actions. Run openrelay ack only for completed work. Other messages are still answered.`,
    );
  return {
    model_started: modelTurns > 0,
    acknowledged: processed,
    model_finished_at: modelTurns ? new Date().toISOString() : undefined,
    pending_after: false,
  };
}
/**
 * Each result is fsynced before sending. Retrying a send or ACK never reruns tools.
 * @param {{ identity: import('./native-runtime.mjs').Identity, root: string, engine: import('./native-runtime.mjs').NativeRuntime,
 *   request?: typeof requestJSON }} options
 * @returns {Promise<NativeDrain>}
 */
export async function drainNative({ identity, root, engine, request = requestJSON }) {
  const call = instanceApi(identity, request);
  const lease = await holdLease(call, engine);
  try {
    return await drainMailbox({
      call,
      identity,
      root,
      engine,
      headers: { 'X-OpenRelay-Receiver': lease.fence },
      setWorking: lease.setWorking,
      signal: lease.signal,
    });
  } finally {
    await lease.release();
  }
}
