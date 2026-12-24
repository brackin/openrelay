// @ts-check
// Webhook verification, payload guards and durable SQLite wake queue for the Hermes receiver.
// Commits incoming webhook IDs and completions in separate transactions so replays succeed at capacity.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const MAX_BODY = 65536;
const REPLAY_MS = 300000;

/**
 * @typedef {{ attempts: number, next_at: number, subscription_id: string | null, refresh_at: number }} QueueState
 */

/** @param {string} code */
export const safeError = (code) => Object.assign(new Error(code), { code });

/** @param {unknown} secret */
export function secretBytes(secret) {
  if (typeof secret !== 'string' || !/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret))
    throw safeError('invalid_webhook_secret');
  const bytes = Buffer.from(secret.slice(6), 'base64');
  if (bytes.length !== 32 || bytes.toString('base64') !== secret.slice(6))
    throw safeError('invalid_webhook_secret');
  return bytes;
}

/** @param {Headers} headers @param {string} raw @param {string} secret @param {number} [now] */
export function verifyWebhook(headers, raw, secret, now = Date.now()) {
  const id = headers.get('webhook-id'),
    stamp = headers.get('webhook-timestamp');
  if (
    !/^[A-Za-z0-9_-]{1,160}$/.test(id ?? '') ||
    !/^\d{1,12}$/.test(stamp ?? '') ||
    Math.abs(now - Number(stamp) * 1000) > REPLAY_MS
  )
    return false;
  const expected = createHmac('sha256', secretBytes(secret))
    .update(`${id}.${stamp}.${raw}`)
    .digest();
  return (headers.get('webhook-signature') ?? '').split(' ').some((value) => {
    if (!/^v1,[A-Za-z0-9+/]{43}=$/.test(value)) return false;
    const signature = Buffer.from(value.slice(3), 'base64');
    return signature.length === expected.length && timingSafeEqual(signature, expected);
  });
}

// Reads at most MAX_BODY bytes, answering 413 itself (and returning null) beyond that.
/** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
export async function readWebhookBody(req, res) {
  const declared = req.headers['content-length'];
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY)) {
    res.writeHead(413).end();
    return null;
  }
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  req.setTimeout(5000, () => req.destroy());
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) {
      res.writeHead(413).end();
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** @param {any} body */
export const isChallenge = (body) =>
  body.type === 'verification' &&
  typeof body.challenge === 'string' &&
  /^[A-Za-z0-9_-]{16,128}$/.test(body.challenge);

/** @param {any} body @param {Headers} headers */
export const isInboxReady = (body, headers) =>
  body.name === 'inbox.ready' &&
  body.eventId === headers.get('webhook-id') &&
  /^evt_[A-Za-z0-9_-]+$/.test(body.eventId) &&
  Number.isSafeInteger(body.data?.pending_count) &&
  body.data.pending_count >= 1 &&
  Number.isSafeInteger(body.data.latest_sequence) &&
  body.data.latest_sequence >= 1 &&
  /^msg_[A-Za-z0-9_]+$/.test(body.data.latest_message_id ?? '');

export class WakeQueue {
  /** @param {string} path */
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,received_at INTEGER NOT NULL,completed_at INTEGER);
      CREATE TABLE IF NOT EXISTS state(id INTEGER PRIMARY KEY CHECK(id=1),attempts INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL DEFAULT 0,subscription_id TEXT,refresh_at INTEGER NOT NULL DEFAULT 0);
      INSERT OR IGNORE INTO state(id) VALUES(1);`);
  }
  /** @template T @param {() => T} change */
  transaction(change) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = change();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  /** @param {string} id @param {number} now */
  enqueue(id, now) {
    return this.transaction(() => {
      // Check duplicates before capacity so a full queue can still accept a replay.
      this.db
        .prepare('DELETE FROM events WHERE completed_at IS NOT NULL AND received_at<?')
        .run(now - 86400000);
      if (this.db.prepare('SELECT 1 FROM events WHERE id=?').get(id)) return false;
      const count = this.db.prepare('SELECT COUNT(*) AS n FROM events').get();
      if (Number(count?.n) >= 10000) throw safeError('queue_full');
      this.db.prepare('INSERT INTO events(id,received_at) VALUES(?,?)').run(id, now);
      this.db.prepare('UPDATE state SET next_at=MIN(next_at,?) WHERE id=1').run(now);
      return true;
    });
  }
  /** The newest unprocessed event's sequence, or null when none is waiting. @returns {number | null} */
  pending() {
    return /** @type {{ through: number | null }} */ (
      this.db.prepare('SELECT MAX(seq) AS through FROM events WHERE completed_at IS NULL').get()
    ).through;
  }
  /** @returns {QueueState} */
  state() {
    return /** @type {QueueState} */ (this.db.prepare('SELECT * FROM state WHERE id=1').get());
  }
  /** @param {number} through @param {number} now */
  complete(through, now) {
    this.transaction(() => {
      this.db
        .prepare('UPDATE events SET completed_at=? WHERE seq<=? AND completed_at IS NULL')
        .run(now, through);
      this.db.exec('UPDATE state SET attempts=0,next_at=0 WHERE id=1');
    });
  }
  /** @param {number} now */
  fail(now) {
    const attempts = Math.min(this.state().attempts + 1, 20);
    this.db
      .prepare('UPDATE state SET attempts=?,next_at=? WHERE id=1')
      .run(attempts, now + Math.min(900000, 30000 * 2 ** (attempts - 1)));
  }
  /** @param {string} id @param {number} refreshAt */
  subscribed(id, refreshAt) {
    this.db
      .prepare('UPDATE state SET subscription_id=?,refresh_at=? WHERE id=1')
      .run(id, refreshAt);
  }
  close() {
    this.db.close();
  }
}
