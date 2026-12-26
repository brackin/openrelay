// Post-commit message signals for agent SSE wakes, webhook timers and browser push.
import type { Message } from '../types';
import { type Db, many, shape, text } from '../db';
import type { SignedIn } from '../operations';
import { notifyPush } from '../delivery/push-delivery';

// Ordinary sends already have the delivery plan. Task cards and retries use the
// committed recipients, skipping quiet deliveries and already handled retries.
function wakeRecipients(db: Db, seq: number, replayed: boolean) {
  return many(
    db,
    shape({ recipient_id: text }),
    `SELECT recipient_id FROM deliveries WHERE message_seq=? AND wake_requested=1${replayed ? ' AND acked_at IS NULL' : ''}`,
    seq,
  ).map((row) => row.recipient_id);
}

/** A committed message and the recipients to signal. A replay sends no second push. */
type Delivery = { message: Message; recipients?: string[]; replayed: boolean };
// Delivery is committed with the message. These signals are retryable hints,
// never a second persistence path or proof that an agent handled the message.
export async function signalMessage(
  { env, url, ctx }: Pick<SignedIn, 'env' | 'url' | 'ctx'>,
  { message, recipients, replayed }: Delivery,
) {
  recipients ??= wakeRecipients(env.DB, message.seq, replayed);
  try {
    env.AGENT_EVENTS?.notify(recipients);
  } catch {
    console.warn(JSON.stringify({ code: 'agent_stream_deferred' }));
  }
  if (!replayed) {
    for (const transport of [env.NATIVE_WAKE, env.MCP_EVENTS]) {
      try {
        transport?.onMessage?.();
      } catch {
        // A failed hint falls back to the durable queue's normal poll.
        console.warn(JSON.stringify({ code: 'wake_timer_deferred' }));
      }
    }
    const job = notifyPush(env, recipients, {
      thread: message.thread_id,
      origin: url.origin,
      message,
    }).catch(() => console.warn(JSON.stringify({ code: 'browser_push_deferred' })));
    if (ctx) ctx.waitUntil(job);
    else await job;
  }
}
