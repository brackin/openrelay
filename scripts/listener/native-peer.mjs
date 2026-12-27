// @ts-check
// JSON-lines transport for resident Codex, Claude and ACP processes.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
/**
 * A turn that ended before its result was saved. Its tools may already have acted, so it needs a
 * person's check and never runs again by itself.
 */
export class InterruptedTurn extends Error {
  constructor(message = 'This turn was interrupted before its result was saved.') {
    super(message);
  }
}

/** @param {unknown} value */
const packet = (value) => value && typeof value === 'object' && !Array.isArray(value);

/** A JSON-lines peer process with request/response correlation. */
export class NativePeer {
  /**
   * @param {string[]} argv
   * @param {{ cwd: string, env: NodeJS.ProcessEnv, timeout?: number, jsonrpc?: boolean }} options
   */
  constructor(argv, { cwd, env, timeout = 300000, jsonrpc = false }) {
    this.jsonrpc = jsonrpc;
    /** @type {Promise<void>|undefined} */
    this.closing = undefined;
    this.timeout = timeout;
    this.waiters = new Map();
    this.listeners = new Set();
    this.seq = 0;
    this.child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    // A missing executable has no process, before its error event arrives.
    this.closed = this.child.pid === undefined;
    this.child.stderr.resume();
    this.child.stdin.on('error', () => {});
    this.lines = createInterface({ input: this.child.stdout });
    this.lines.on('line', (line) => {
      if (Buffer.byteLength(line) > 8 * 1024 * 1024) return this.close();
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (!this.accepts(m)) return;
      if (m.id !== undefined && this.waiters.has(m.id) && !m.method) {
        const w = this.waiters.get(m.id);
        this.waiters.delete(m.id);
        clearTimeout(w.timer);
        if (m.error)
          w.reject(Error('Native ' + w.method + ' RPC rejected (' + m.error.code + ').'));
        else w.resolve(m.result);
      } else for (const listener of this.listeners) listener(m);
    });
    const failed = () => {
      this.closed = true;
      for (const w of this.waiters.values()) {
        clearTimeout(w.timer);
        w.reject(Error('Native runtime disconnected.'));
      }
      this.waiters.clear();
      for (const listener of this.listeners) listener({ type: 'native_disconnected' });
    };
    this.child.on('error', failed);
    this.child.on('close', failed);
  }
  /** @param {{jsonrpc?:unknown}} m */
  accepts(m) {
    return !this.closing && packet(m) && (!this.jsonrpc || m.jsonrpc === '2.0');
  }
  /** @param {object} m */
  send(m) {
    if (this.closed || this.closing) throw Error('Native runtime disconnected.');
    this.child.stdin.write(JSON.stringify(this.jsonrpc ? { jsonrpc: '2.0', ...m } : m) + '\n');
  }
  /** @param {string} method @param {unknown} params @param {number} [timeout] */
  request(method, params, timeout = this.timeout) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq,
        timer = setTimeout(() => {
          this.waiters.delete(id);
          reject(
            Object.assign(Error('Native RPC timed out; acceptance is unknown.'), {
              code: 'ETIMEDOUT',
            }),
          );
        }, timeout);
      this.waiters.set(id, { resolve, reject, timer, method });
      try {
        this.send({ id, method, params });
      } catch (e) {
        clearTimeout(timer);
        this.waiters.delete(id);
        reject(e);
      }
    });
  }
  close() {
    return (this.closing ??= this.stop());
  }
  async stop() {
    if (this.closed) return;
    this.child.stdin.end();
    // Let ACP read its final cancellation and EOF before escalating shutdown.
    const terminate = () => this.child.kill('SIGTERM');
    const grace = this.jsonrpc ? setTimeout(terminate, 250) : undefined;
    if (!grace) terminate();
    await new Promise((r) => {
      const t = setTimeout(() => {
        this.child.kill('SIGKILL');
        r(undefined);
      }, 3000);
      this.child.once('close', () => {
        clearTimeout(grace);
        clearTimeout(t);
        r(undefined);
      });
    });
    this.lines.close();
  }
}
/**
 * @template Event, Result
 * @param {NativePeer} peer
 * @param {(message: Event) => Result | undefined} accept
 * @param {{timeout: number, signal?: AbortSignal}} options
 * @returns {Promise<Result>}
 */
export function awaitResult(peer, accept, { timeout, signal }) {
  return new Promise((resolve, reject) => {
    let done = false;
    /** @param {{error: unknown}|{value: Result}} outcome */
    const finish = (outcome) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      peer.listeners.delete(listener);
      signal?.removeEventListener('abort', abort);
      if ('error' in outcome) reject(outcome.error);
      else resolve(outcome.value);
    };
    const abort = () =>
      finish({ error: Error('Native turn interrupted; pending work is retained.') });
    const timer = setTimeout(() => {
      finish({
        error: Error('Native turn timed out; reconcile its saved session before retrying.'),
      });
      void peer.close();
    }, timeout);
    /** @param {Event} m */
    const listener = (m) => {
      try {
        const value = accept(m);
        if (value !== undefined) finish({ value });
      } catch (e) {
        finish({ error: e });
      }
    };
    peer.listeners.add(listener);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}
