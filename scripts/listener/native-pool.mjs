// @ts-check
// Only explicitly isolated recipes can run unrelated conversations concurrently.
// Every worker still has its own serial turn queue, workspace lock and idle timer.
import { hash } from 'node:crypto';
import { join } from 'node:path';
import { privateDirectory } from '../shared/private-state.mjs';
import { isolatedWorkspace } from './recipes.mjs';

/** @import { NativeInput, NativeRuntime } from './native-runtime.mjs' */

const MAX_WORKERS = 4;
export class NativePool {
  /** @param {NativeRuntime} owner @param {typeof NativeRuntime} Worker */
  constructor(owner, Worker) {
    this.owner = owner;
    this.Worker = Worker;
    /** @type {Map<string,NativeRuntime>} */
    this.workers = new Map();
    /** @type {Map<string,Promise<void>>} */
    this.retiring = new Map();
    /** @type {Promise<unknown>} */
    this.admission = Promise.resolve();
  }

  /** @param {NativeInput & {signal: AbortSignal}} task */
  run(task) {
    // Preserve arrival order across asynchronous directory checks. Release
    // admission as soon as the task joins its worker, before the model runs.
    const queued = this.admission.then(() => this.enqueue(task));
    this.admission = queued.then(
      () => undefined,
      () => undefined,
    );
    return queued.then(({ result }) => result);
  }

  /** @param {NativeInput & {signal: AbortSignal}} task */
  async enqueue(task) {
    task.signal.throwIfAborted();
    const { env, identity, runner, root, spawnPeer } = this.owner;
    if (
      runner.result_protocol === 'openclaw' ||
      runner.cwd !== (await isolatedWorkspace(env, identity))
    )
      throw Error('Invalid isolated workspace for this connection.');
    const key = hash('sha256', task.message.thread_id);
    const cwd = await privateDirectory(join(runner.cwd, key), 'Conversation workspace');
    task.signal.throwIfAborted();
    let worker = this.workers.get(key);
    if (!worker) {
      const idle = await this.idleWorker();
      task.signal.throwIfAborted();
      worker = new this.Worker({
        runner: { ...runner, cwd, isolated_workspace: false },
        root,
        identity,
        env: { ...env, PWD: cwd },
        spawnPeer,
      });
      // Construction starts no processes. Reserve the slot now and wait for
      // its prior owner on the replacement queue only. A returning chat also
      // waits for its own previous host to release the saved session.
      if (idle) worker.serial = Promise.all([this.retire(idle), this.retiring.get(key)]);
    }
    this.workers.delete(key);
    this.workers.set(key, worker);
    return { result: worker.run(task) };
  }

  async idleWorker() {
    while (this.workers.size >= MAX_WORKERS) {
      // An exited host or a legacy CLI leaves a slot with no process to reuse.
      // Preserve the least-recently-used order among the remaining warm peers.
      let oldest;
      for (const [key, worker] of this.workers) {
        if (worker.pending) continue;
        if (!worker.warm) return { key, worker };
        oldest ??= { key, worker };
      }
      if (oldest) return oldest;
      await Promise.race([...this.workers.values()].map((worker) => worker.serial));
    }
  }

  /** @param {{key:string, worker:NativeRuntime}} idle */
  retire({ key, worker }) {
    this.workers.delete(key);
    const stopped = worker.close().finally(() => this.retiring.delete(key));
    this.retiring.set(key, stopped);
    return stopped;
  }

  close() {
    // The owner aborts all admitted and waiting turns before calling close.
    const stopped = [...this.workers.values()].map((worker) => worker.close());
    this.workers.clear();
    this.admission = Promise.allSettled([this.admission, ...stopped, ...this.retiring.values()]);
    return this.admission;
  }
}
