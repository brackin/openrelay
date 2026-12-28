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
      await this.makeRoom();
      task.signal.throwIfAborted();
      worker = new this.Worker({
        runner: { ...runner, cwd, isolated_workspace: false },
        root,
        identity,
        env: { ...env, PWD: cwd },
        spawnPeer,
      });
    }
    this.workers.delete(key);
    this.workers.set(key, worker);
    return { result: worker.run(task) };
  }

  async makeRoom() {
    while (this.workers.size >= MAX_WORKERS) {
      for (const [key, worker] of this.workers) {
        if (worker.pending) continue;
        this.workers.delete(key);
        await worker.close();
        return;
      }
      await Promise.race([...this.workers.values()].map((worker) => worker.serial));
    }
  }

  close() {
    // The owner aborts all admitted and waiting turns before calling close.
    const stopped = [...this.workers.values()].map((worker) => worker.close());
    this.workers.clear();
    this.admission = Promise.allSettled([this.admission, ...stopped]);
    return this.admission;
  }
}
