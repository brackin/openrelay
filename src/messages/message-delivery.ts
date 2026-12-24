// Post-commit message signals for wake timers, browser push and direct hints.
import type { Message } from '../types';
import type { SignedIn } from '../operations';
import { notifyPush } from '../delivery/push-delivery';
import { directHints } from '../delivery/receiver';

/** A committed message and the recipients to signal. A replay sends no second push. */
type Delivery = { message: Message; recipients: string[]; replayed: boolean };
// Delivery is committed with the message. These signals are retryable hints,
// never a second persistence path or proof that an agent handled the message.
export async function signalMessage(
  { env, url, ctx }: Pick<SignedIn, 'env' | 'url' | 'ctx'>,
  { message, recipients, replayed }: Delivery,
) {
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
  return directHints(env, message, recipients);
}
