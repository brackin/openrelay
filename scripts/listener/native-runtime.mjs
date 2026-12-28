// @ts-check
// Native runtime for host agents: line protocols with one durable session per mailbox conversation.
import { hostCliTurn } from './native-host-cli.mjs';
import { NativePool } from './native-pool.mjs';
import { AcpHost } from './native-acp.mjs';
import {
  preflight,
  prepareCodex,
  finalText,
  earlyCompletion,
  completedTurn,
} from './native-codex.mjs';
import { InterruptedTurn, NativePeer, awaitResult } from './native-peer.mjs';
import { rm } from 'node:fs/promises';
import { nativeSession, beginTurn, taskCheckpoint } from './native-session.mjs';
import { randomUUID } from 'node:crypto';
import { writeState, workspaceTurn } from '../shared/private-state.mjs';
import { clientMetadata } from '../update/version.mjs';
/**
 * A native recipe: the receiver answers each message itself through a resident host session.
 * @typedef {{ mode: 'native', argv: string[], cwd: string, timeout_seconds: number, result_protocol: 'codex' | 'claude' | 'hermes' | 'opencode' | 'openclaw', agent_id?: string, isolated_workspace?: boolean }} NativeRecipe
 * @typedef {{ url: string, principal_id: string, token: string }} Identity A saved connection profile.
 */
/**
 * @typedef {{phase?:string,native_id?:string,native_turn_id?:string}} Progress
 * @typedef {Progress & {save?:(patch:Progress)=>Promise<void>}} Checkpoint
 * @typedef {{native_id:string,runtime:string,peer_id?:string,process_id?:number,resumed?:boolean,transport?:'acp',gateway_key?:string}} Binding
 * @typedef {{path:string,binding:Binding|null,checkpoint?:Checkpoint,prompt:string,signal?:AbortSignal}} Session
 * @typedef {{message:{id:string,thread_id:string},thread:unknown,checkpoint?:Checkpoint,coordination?:{instructions?:unknown,agent_instructions?:unknown},recipientName?:string,signal?:AbortSignal,fresh?:boolean,onHostStart?:()=>void}} NativeInput
 * @typedef {{type:string,text?:string,content?:string|{type:string,text?:string}[]}} HostItem
 * @typedef {{id:string,status:string,items?:HostItem[]}} HostTurn
 * @typedef {{threadId:string,turnId?:string,item:HostItem}} CompletedItem
 * @typedef {{type?:string,method?:undefined}|{type?:string,method:'item/completed',params:CompletedItem}|{type?:string,method:'turn/completed',params:{threadId:string,turn:HostTurn}}} CodexEvent
 * @typedef {{type:string,session_id:string,request_id?:string,message?:{content?:{type:string}[]},permission_denials?:unknown[],is_error?:boolean,subtype?:string,result?:unknown}} ClaudeEvent
 */
/** @param {ClaudeEvent} message @param {Binding} binding */
function claudeAnswer(message, binding) {
  if (message.session_id !== binding.native_id)
    throw Error('Claude returned a different session identity.');
  if (typeof message.result !== 'string' || !message.result.trim())
    throw Error('Claude returned no final answer.');
  return message.result;
}
/** @param {ClaudeEvent} message */
function usedTool(message) {
  return (
    message.type === 'assistant' &&
    message.message?.content?.some((block) => block.type === 'tool_use')
  );
}
export class NativeRuntime {
  /**
   * @param {{ runner: NativeRecipe, root: string, identity: Identity, env?: NodeJS.ProcessEnv, signal?: AbortSignal, spawnPeer?: (argv: string[], options: { cwd: string, env: NodeJS.ProcessEnv, timeout: number, jsonrpc?: boolean }) => NativePeer }} options
   */
  constructor({
    runner,
    root,
    identity,
    env = process.env,
    signal,
    spawnPeer = (argv, opts) => new NativePeer(argv, opts),
  }) {
    this.runner = runner;
    this.root = root;
    this.identity = identity;
    this.env = env;
    this.signal = signal;
    this.spawnPeer = spawnPeer;
    /** @type {Map<string, NativePeer>} */
    this.claude = new Map();
    this.acp = new AcpHost(runner, env, spawnPeer);
    this.stop = new AbortController();
    /** @type {NodeJS.Timeout | undefined} */
    this.idle = undefined;
    this.pending = 0;
    /** @type {NativePeer | null} */
    this.codex = null;
    /** @type {Promise<unknown>} */
    this.serial = Promise.resolve();
    this.pool =
      runner.isolated_workspace === true ? new NativePool(this, NativeRuntime) : undefined;
  }
  get warm() {
    return [this.codex, this.acp.peer, ...this.claude.values()].some((p) => p && !p.closed);
  }
  /** @param {NativeInput} task @returns {Promise<string>} */
  run(task) {
    const signals = [this.stop.signal];
    if (task.signal) signals.push(task.signal);
    if (this.signal) signals.push(this.signal);
    const signal = AbortSignal.any(signals);
    if (this.pool) return this.pool.run({ ...task, signal });
    // Cancel expiry when the message joins the queue, even while the workspace is busy.
    clearTimeout(this.idle);
    this.pending++;
    const work = this.serial
      .then(() =>
        workspaceTurn(this.runner.cwd, signal, () => {
          task.onHostStart?.();
          return this.perform({ ...task, signal });
        }),
      )
      .finally(() => {
        if (--this.pending || !(this.codex || this.claude.size || this.acp.peer)) return;
        this.idle = setTimeout(() => {
          // A message arriving during shutdown waits for the old workers to exit.
          this.serial = this.releasePeers();
        }, 15 * 60_000);
        this.idle.unref();
      });
    this.serial = work.catch(() => {});
    return work;
  }
  /** @param {'claude'|'codex'} runtime @param {string[]} args */
  async peer(runtime, args) {
    const env = { ...this.env };
    // This is a dedicated worker, not an injected turn in the installer's temporary session.
    // Preserve authentication, configured permissions and sandbox constraints.
    if (runtime === 'claude') {
      delete env.CLAUDECODE;
      delete env.CLAUDE_CODE_MESSAGING_SOCKET;
    }
    if (runtime === 'codex') delete env.CODEX_THREAD_ID;
    return this.spawnPeer([this.runner.argv[0], ...args], {
      cwd: this.runner.cwd,
      env,
      timeout: this.runner.timeout_seconds * 1000,
    });
  }
  /** @param {AbortSignal} signal */
  async codexPeer(signal) {
    if (this.codex && !this.codex.closed && !this.codex.closing) return this.codex;
    const p = await this.peer('codex', ['app-server', '--listen', 'stdio://']);
    this.codex = p;
    // Retain the host's configured approval/sandbox policies. Do not silently grant more.
    p.listeners.add(
      /** @param {{id?:string|number,method?:string}} m */ (m) => {
        if (m.method && m.id !== undefined)
          p.send({
            id: m.id,
            error: {
              code: -32000,
              message: 'No interactive operator is attached to this background receiver.',
            },
          });
      },
    );
    try {
      signal.throwIfAborted();
      await preflight(p, 'initialize', {
        clientInfo: {
          name: 'openrelay',
          title: 'Relay receiver',
          version: (await clientMetadata()).version ?? '0.1.0',
        },
      });
      p.send({ method: 'initialized' });
    } catch (error) {
      this.codex = null;
      await p.close();
      throw error;
    }
    // A restarted host can reuse a PID without retaining a resident session.
    this.codexPeerId = randomUUID();
    return p;
  }
  /** @param {NativeInput} task */
  async perform(task) {
    const session = await nativeSession(this, task);
    switch (this.runner.result_protocol) {
      case 'hermes':
      case 'opencode':
      case 'openclaw':
        return this.hostTurn(session);
      case 'codex':
        return this.codexTurn(session);
      case 'claude':
        return this.claudeTurn(session);
      default:
        throw Error('Unsupported native protocol.');
    }
  }

  /** @param {Session} session */
  async hostTurn({ path, binding, prompt, checkpoint, signal = this.stop.signal }) {
    if (checkpoint?.phase === 'running') throw new InterruptedTurn();
    const answer = await this.acp.run({ path, binding, prompt, checkpoint, signal });
    if (answer !== undefined) return answer;
    return hostCliTurn({
      runner: this.runner,
      root: this.root,
      prompt,
      binding,
      /** @param {Binding} value */
      save: (value) => writeState(path, value),
      checkpoint,
      env: this.env,
      signal,
    });
  }

  /** @param {Session & {marker:string,fresh?:boolean}} session */
  async codexTurn({ signal = this.stop.signal, ...session }) {
    // Cancellation must also interrupt the RPCs before a turn has an ID.
    const abort = () => {
      void this.codex?.close();
    };
    signal.throwIfAborted();
    signal.addEventListener('abort', abort, { once: true });
    try {
      const p = await this.codexPeer(signal);
      if (!this.codexPeerId) throw new InterruptedTurn();
      const plan = await prepareCodex(p, session, {
        cwd: this.runner.cwd,
        peerId: this.codexPeerId,
      });
      if (typeof plan === 'string') return plan;
      signal.throwIfAborted();
      return await this.runCodex(p, { ...session, ...plan, signal });
    } catch (error) {
      if (error.code === 'ETIMEDOUT') await this.codex?.close();
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  /** @param {NativePeer} p @param {{binding:Binding,prompt:string,checkpoint?:Checkpoint,skill:{name:string,path:string},signal?:AbortSignal}} options */
  async runCodex(p, { binding, prompt, checkpoint, skill, signal }) {
    /** @type {string|undefined} */
    let accepted;
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let deadline;
    /** @type {CompletedItem[]} */
    const items = [];
    /** @param {HostTurn} t */
    const finish = (t) => {
      if (accepted && t.id !== accepted) return;
      if (!accepted) {
        const match = earlyCompletion(t, items, prompt);
        if (match === 'exact') deadline = setTimeout(() => void p.close(), 2000);
        if (match === 'stale') return;
      }
      return completedTurn(t, items);
    };
    const completed = awaitResult(
      p,
      /** @param {CodexEvent} m */
      (m) => {
        if (m.type === 'native_disconnected') throw Error('Codex disconnected before completion.');
        if (m.method === 'item/completed' && m.params.threadId === binding.native_id)
          items.push(m.params);
        if (m.method === 'turn/completed' && m.params.threadId === binding.native_id)
          return finish(m.params.turn);
      },
      { timeout: this.runner.timeout_seconds * 1000, signal },
    );
    // Attach a rejection handler before a failed RPC can leave the completion promise unobserved.
    completed.catch(() => {});
    let turn;
    try {
      await beginTurn(checkpoint, binding.native_id, signal);
      const nativeTurn = await p.request('turn/start', {
        threadId: binding.native_id,
        input: [
          { type: 'skill', name: skill.name, path: skill.path },
          { type: 'text', text: prompt },
        ],
      });
      accepted = nativeTurn.turn.id;
      clearTimeout(deadline);
      await taskCheckpoint(checkpoint, {
        phase: 'running',
        native_id: binding.native_id,
        native_turn_id: accepted,
      });
      turn = await completed;
    } catch (e) {
      clearTimeout(deadline);
      await p.close();
      throw e;
    }
    const text = turn && finalText(turn);
    if (!turn || turn.id !== accepted || turn.status !== 'completed' || !text)
      throw Error('Codex did not produce a successful answer for this accepted turn.');
    return text;
  }

  /** @param {Pick<Session,'binding'|'path'> & {key:string}} options */
  async claudePeer({ key, binding, path }) {
    let p = this.claude.get(key);
    const fresh = !binding;
    if (!binding) {
      // Never send into a resident session whose durable identity was lost.
      if (p && !p.closed) throw new InterruptedTurn();
      binding = { native_id: randomUUID(), runtime: 'claude' };
      await writeState(path, binding);
    }
    if (!p || p.closed) {
      p = await this.peer('claude', [
        '-p',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        '--setting-sources',
        'user,project',
        '--permission-mode',
        'dontAsk',
        '--allowedTools',
        'Bash',
        'Read',
        'Write',
        'Edit',
        'Glob',
        'Grep',
        'Skill',
        'WebSearch',
        'WebFetch',
        fresh ? '--session-id' : '--resume',
        binding.native_id,
      ]);
    }
    // A resumed process is as recent as a reused one. Discard disconnected
    // sessions before evicting a live process, then use least recent activity.
    this.claude.delete(key);
    this.claude.set(key, p);
    if (this.claude.size > 4) {
      const candidates = [...this.claude];
      const [oldKey, old] =
        candidates.find(([id, peer]) => id !== key && peer.closed) ?? candidates[0];
      await old.close();
      this.claude.delete(oldKey);
    }
    return { peer: p, binding, fresh };
  }

  /** @param {Session & {key:string}} session */
  async claudeTurn({ key, path, binding: previous, checkpoint, prompt, signal }) {
    if (checkpoint?.phase === 'running') throw new InterruptedTurn();
    const { peer: p, binding, fresh } = await this.claudePeer({ key, binding: previous, path });
    let sent = false,
      toolActivity = false,
      safeFailure = false;
    const completed = awaitResult(
      p,
      /** @param {ClaudeEvent} m */
      (m) => {
        if (m.type === 'native_disconnected') throw Error('Claude disconnected before completion.');
        if (usedTool(m)) toolActivity = true;
        if (m.type === 'control_request') {
          p.send({
            type: 'control_response',
            response: {
              subtype: 'error',
              request_id: m.request_id,
              error: 'No interactive operator is attached; use configured native permissions.',
            },
          });
          return;
        }
        if (m.type === 'result') {
          if (m.is_error || m.subtype !== 'success' || m.permission_denials?.length) {
            safeFailure = !toolActivity;
            throw Error('Claude did not complete successfully.');
          }
          return claudeAnswer(m, binding);
        }
      },
      { timeout: this.runner.timeout_seconds * 1000, signal },
    );
    completed.catch(() => {});
    try {
      await beginTurn(checkpoint, binding.native_id, signal);
      p.send({
        type: 'user',
        session_id: binding.native_id,
        message: { role: 'user', content: prompt },
        parent_tool_use_id: null,
        uuid: randomUUID(),
      });
      sent = true;
      return await completed;
    } catch (e) {
      try {
        // Claude never saved a new session it was sent nothing for, so it cannot be resumed.
        if (!sent && fresh) await rm(path, { force: true });
        if (!sent || safeFailure) await taskCheckpoint(checkpoint, { phase: 'queued' });
      } finally {
        await p.close();
      }
      throw e;
    }
  }
  async releasePeers() {
    const workers = [...this.claude.values()];
    if (this.codex) workers.push(this.codex);
    this.claude.clear();
    this.codex = null;
    await Promise.allSettled([this.acp.close(), ...workers.map((p) => p.close())]);
  }
  async close() {
    clearTimeout(this.idle);
    this.stop.abort();
    this.stop = new AbortController();
    this.serial = Promise.allSettled([this.serial, this.releasePeers(), this.pool?.close()]);
    await this.serial;
  }
}
