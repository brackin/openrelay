// @ts-check
// JSON-lines transport for resident Codex, Claude and ACP processes.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { forwardWorkerStops, signalWorker } from './process.mjs';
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
/** @typedef {{ cwd: string, env: NodeJS.ProcessEnv, timeout?: number, jsonrpc?: boolean }} PeerOptions */
export class NativePeer {
  /**
   * @param {string[]} argv
   * @param {PeerOptions} options
   */
  constructor(argv, { cwd, env, timeout = 300000, jsonrpc = false }) {
    this.jsonrpc = jsonrpc;
    /** @type {Promise<void>|undefined} */
    this.closing = undefined;
    this.timeout = timeout;
    this.waiters = new Map();
    this.listeners = new Set();
    this.seq = 0;
    this.child = spawn(argv[0], argv.slice(1), {
      cwd,
      env,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    this.closed = this.child.pid === undefined;
    this.exited = Promise.withResolvers();
    /** @type {NodeJS.Timeout | undefined} */
    this.drain = undefined;
    const stop = () => {
      void this.close();
    };
    this.stopForwarding = forwardWorkerStops(stop);
    this.lines = createInterface({ input: this.child.stdout });
    this.lines.on('line', (line) => this.receive(line));
    this.lines.on('error', stop);
    this.lines.once('close', stop);
    this.child.stdin.on('error', () => this.retire());
    this.child.stdin.once('close', () => this.retire());
    this.child.on('error', stop);
    this.child.once('exit', () => {
      this.exited.resolve(undefined);
      this.retire();
      // A tool can keep a dead host's pipes open. Only signal this peer's own group.
      if (process.platform !== 'win32') this.signal('SIGKILL');
    });
    this.child.once('close', stop);
  }
  // Reject new sends immediately. Node can report exit before the last stdout
  // chunk arrives. Usually readline reaches EOF first, but inherited pipes
  // outside our group must never hold pending RPCs until the model timeout.
  retire() {
    if (this.closed) return;
    this.closed = true;
    this.drain = setTimeout(() => void this.close(), 250);
  }
  /** @param {string} line */
  receive(line) {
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
      if (m.error) w.reject(Error('Native ' + w.method + ' RPC rejected (' + m.error.code + ').'));
      else w.resolve(m.result);
    } else for (const listener of this.listeners) listener(m);
  }
  /** @param {{jsonrpc?:unknown, id?:unknown, method?:unknown}} m */
  accepts(m) {
    if (this.closing || !packet(m)) return false;
    // A buffered host request cannot be answered after the input pipe broke.
    if (this.closed && m.id !== undefined && m.method) return false;
    return !this.jsonrpc || m.jsonrpc === '2.0';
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
    this.closed = true;
    // Publish the shutdown promise before notifying any reentrant listener.
    return (this.closing ??= Promise.resolve().then(() => this.stop()));
  }
  // A group signal can fail even after the host has exited. Neither the
  // exit callback nor a shutdown timer can propagate an error to the caller.
  warned = false;
  /** @param {NodeJS.Signals} signal */
  signal(signal) {
    try {
      signalWorker(this.child, signal);
    } catch {
      if (this.warned) return;
      this.warned = true;
      process.emitWarning(
        'Native worker cleanup failed. Check for running processes before retrying.',
      );
    }
  }
  async stop() {
    clearTimeout(this.drain);
    for (const w of this.waiters.values()) {
      clearTimeout(w.timer);
      w.reject(Error('Native runtime disconnected.'));
    }
    this.waiters.clear();
    for (const listener of this.listeners) listener({ type: 'native_disconnected' });
    const child = this.child;
    try {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      child.stdin.end();
      // Give ACP a chance to read its final cancellation and EOF. Escalate
      // before the supervisor's three-second shutdown deadline.
      const terminate = () => this.signal('SIGTERM');
      const grace = this.jsonrpc ? setTimeout(terminate, 250) : undefined;
      if (!grace) terminate();
      const force = setTimeout(() => {
        this.signal('SIGKILL');
        this.exited.resolve(undefined);
      }, 2000);
      await this.exited.promise;
      clearTimeout(grace);
      clearTimeout(force);
    } finally {
      this.lines.close();
      child.stdin.destroy();
      child.stdout.destroy();
      this.stopForwarding();
    }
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
    if (peer.closed || peer.closing) return reject(Error('Native runtime disconnected.'));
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
