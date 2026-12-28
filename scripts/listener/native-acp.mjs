// @ts-check
// One ACP connection per resident listener. The mailbox owns acceptance and delivery.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { basename } from 'node:path';
import { writeState } from '../shared/private-state.mjs';
import { isMessageText, MAX_TEXT_BYTES } from '../shared/message-text.mjs';
import { InterruptedTurn } from './native-peer.mjs';
import { beginTurn } from './native-session.mjs';

/** @import { NativePeer } from './native-peer.mjs' */
/** @import { NativeRecipe, Session } from './native-runtime.mjs' */
/**
 * @typedef {{sessionUpdate?:string, messageId?:string, content?:{type?:string,text?:string}, status?:string, _meta?:Record<string,unknown>}} Update
 * @typedef {{id?:number|string,method?:string,params?:{sessionId?:string,update?:Update,options?:{kind:string,optionId:string}[]}}} Event
 * @typedef {{text:string,failed:boolean,completedTool:boolean,messageId?:string}} Reply
 * @typedef {{protocolVersion?:number,agentCapabilities?:{loadSession?:boolean,sessionCapabilities?:{resume?:object}}}} Hello
 * @typedef {(argv:string[],options:{cwd:string,env:NodeJS.ProcessEnv,timeout:number,jsonrpc:boolean}) => NativePeer} Spawn
 */
const execute = promisify(execFile);
// A busy listener may receive work continuously and never reach idle expiry.
const MAX_SESSIONS = 16;

// The existing OpenClaw recipe is local. Never silently route a private message to a
// configured remote Gateway. Let its own CLI resolve local auth, without reading keys.
/** @param {NativeRecipe} runner @param {NodeJS.ProcessEnv} env @param {AbortSignal} signal */
async function localGateway(runner, env, signal) {
  if (!runner.agent_id || !/^[a-z0-9_-]+$/i.test(runner.agent_id) || env.OPENCLAW_GATEWAY_URL)
    return false;
  const { stdout } = await execute(runner.argv[0], ['config', 'get', 'gateway.mode', '--json'], {
    cwd: runner.cwd,
    env,
    signal,
    timeout: 10000,
    maxBuffer: 4096,
  });
  return JSON.parse(stdout) === 'local';
}

// No interactive operator and no client-provided filesystem, terminal or approval rights.
/** @param {NativePeer} peer @param {Event} event */
function answerRequest(peer, { id, method, params }) {
  if (id === undefined || !method || peer.closed) return;
  if (method === 'session/request_permission') {
    const reject = Array.isArray(params?.options)
      ? params.options.find((o) => o?.kind === 'reject_once')
      : undefined;
    const outcome = reject?.optionId
      ? { outcome: 'selected', optionId: reject.optionId }
      : { outcome: 'cancelled' };
    peer.send({ id, result: { outcome } });
  } else {
    peer.send({ id, error: { code: -32601, message: 'Unsupported ACP client method.' } });
  }
}

// Tool preambles, previous messages, thoughts and child sessions aren't final replies.
/** @param {Reply} reply @param {Update} update */
function appendText(reply, update) {
  if (update.messageId && update.messageId !== reply.messageId) reply.text = '';
  reply.messageId = update.messageId ?? reply.messageId;
  if (update.content?.type !== 'text' || typeof update.content.text !== 'string') {
    reply.failed = true;
    return;
  }
  reply.text += update.content.text;
  if (reply.text.length > MAX_TEXT_BYTES) reply.failed = true;
}

/** @param {Reply} reply @param {Update} update */
function applyUpdate(reply, update) {
  if (update._meta?.['opencode/child-session']) return;
  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
      appendText(reply, update);
      break;
    case 'tool_call':
    case 'tool_call_update':
      if (update.status === 'failed') reply.failed = true;
      if (update.status === 'completed') reply.completedTool = true;
      if (update.sessionUpdate === 'tool_call') reply.text = '';
      break;
  }
}

/** @param {Reply} reply @param {string} host */
function finalAnswer({ failed, text, completedTool }, host) {
  if (failed || (host === 'openclaw' && text.includes('[OpenClaw interruption]')))
    throw Error('ACP did not complete this native turn.');
  if (host === 'hermes' && !text.trim() && completedTool) return '[openrelay:no-reply]';
  if (!isMessageText(text.trim())) throw Error('ACP returned no usable final answer.');
  return text.trim();
}

// Listen only during session/prompt. session/load can replay the entire private history.
/** @param {NativePeer} peer @param {string} sessionId @param {{prompt:string,host:string}} input */
async function promptTurn(peer, sessionId, { prompt, host }) {
  const reply = { text: '', failed: false, completedTool: false };
  /** @param {Event} event */
  const collect = ({ method, params }) => {
    if (method === 'session/request_permission') reply.failed = true;
    if (reply.failed || method !== 'session/update' || params?.sessionId !== sessionId) return;
    if (params.update) applyUpdate(reply, params.update);
  };
  peer.listeners.add(collect);
  try {
    const result = await peer.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: prompt }],
    });
    if (
      result?.stopReason !== 'end_turn' ||
      (result.sessionId !== undefined && result.sessionId !== sessionId)
    )
      throw Error('ACP did not complete this native turn.');
    return finalAnswer(reply, host);
  } catch (error) {
    if (error.code === 'ETIMEDOUT' && !peer.closed && !peer.closing)
      peer.send({ method: 'session/cancel', params: { sessionId } });
    throw error;
  } finally {
    peer.listeners.delete(collect);
  }
}

/** @param {Hello} hello */
function restoreMethod(hello) {
  const caps = hello?.agentCapabilities;
  if (hello?.protocolVersion !== 1) throw Error('Unsupported ACP version.');
  if (caps?.sessionCapabilities?.resume) return 'session/resume';
  if (caps?.loadSession === true) return 'session/load';
  throw Error('ACP cannot restore sessions.');
}

/** @param {Session['binding']} binding @param {string} runtime @param {string|undefined} gatewayKey */
function savedSession(binding, runtime, gatewayKey) {
  // A legacy Hermes result ID was never a resumable binding. OpenCode IDs are shared.
  const saved = binding?.transport === 'acp' || runtime === 'opencode' ? binding : null;
  if (saved && (!saved.native_id || saved.runtime !== runtime || saved.gateway_key !== gatewayKey))
    throw new InterruptedTurn();
  return saved;
}

/** @param {Session} session @param {NativeRecipe} runner */
function sessionTarget({ path, binding }, { result_protocol: runtime, agent_id, cwd }) {
  // OpenClaw uses a Gateway routing key in addition to the ACP client session ID.
  const gatewayKey =
    runtime === 'openclaw'
      ? 'agent:' + agent_id + ':openrelay:' + basename(path, '.json')
      : undefined;
  const saved = savedSession(binding, runtime, gatewayKey);
  const params = {
    cwd,
    mcpServers: [],
    ...(saved ? { sessionId: saved.native_id } : {}),
    ...(gatewayKey ? { _meta: { sessionKey: gatewayKey, requireExistingSession: !!saved } } : {}),
  };
  return { gatewayKey, params };
}

/** @param {{sessionId?:string}} result @param {string|undefined} expected */
function verifiedId(result, expected) {
  const id = expected ?? result?.sessionId;
  if (
    !result ||
    typeof result !== 'object' ||
    typeof id !== 'string' ||
    !id.trim() ||
    (result.sessionId !== undefined && result.sessionId !== id)
  )
    throw new InterruptedTurn('ACP session identity changed.');
  return id;
}

export class AcpHost {
  /** @param {NativeRecipe} runner @param {NodeJS.ProcessEnv} env @param {Spawn} spawn */
  constructor(runner, env, spawn) {
    this.runner = runner;
    this.env = { ...env, PWD: runner.cwd };
    this.spawn = spawn;
    /** @type {NativePeer | undefined} */
    this.peer = undefined;
    /** @type {Map<string,string>} */
    this.sessions = new Map();
    this.resume = 'session/load';
    this.canDetach = false;
    this.closing = Promise.resolve();
    this.retryAfter = 0;
    this.verified = false;
  }

  close() {
    if (this.peer) this.closing = this.peer.close();
    this.peer = undefined;
    this.sessions.clear();
    return this.closing;
  }

  /** @param {string} path */
  async makeRoom(path) {
    if (this.sessions.has(path) || this.sessions.size < MAX_SESSIONS) return;
    // Older ACP hosts release their sessions only when the connection ends.
    if (!this.peer || this.peer.closed || !this.canDetach) return this.close();
    const [old, sessionId] = [...this.sessions][0];
    try {
      await this.peer.request('session/close', { sessionId }, 2000);
      this.sessions.delete(old);
    } catch {
      // Only an idle session was being evicted. Reconnect before accepting
      // any prompt instead of letting a failed eviction stall the next chat.
      await this.close();
    }
  }

  // A legacy executable may not implement ACP. Probe once per burst, before supplying
  // any message data. A saved ACP binding can never fall back to another transport.
  /** @param {AbortSignal} signal @param {boolean} required */
  async connect(signal, required) {
    if (this.peer && !this.peer.closed) return this.peer;
    if (!required && Date.now() < this.retryAfter) return;
    const { cwd, argv, result_protocol: host, timeout_seconds } = this.runner;
    const timeout = timeout_seconds * 1000;
    this.sessions.clear();
    try {
      const args = [argv[0], 'acp'];
      if (host === 'openclaw') {
        if (!(await localGateway(this.runner, this.env, signal)))
          throw Error('No local OpenClaw gateway.');
        args.push('--no-prefix-cwd');
      }
      signal.throwIfAborted();
      const peer = this.spawn(args, { cwd, env: this.env, timeout, jsonrpc: true });
      this.peer = peer;
      peer.listeners.add(/** @param {Event} m */ (m) => answerRequest(peer, m));
      const hello = await peer.request(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {},
        },
        Math.min(timeout, 15000),
      );
      this.resume = restoreMethod(hello);
      this.canDetach = !!hello.agentCapabilities.sessionCapabilities?.close;
      this.retryAfter = 0;
      this.verified = true;
      return peer;
    } catch {
      await this.close();
      signal.throwIfAborted();
      // Only cache an unsupported legacy probe. A previously working
      // connection or an exact ACP binding must be allowed to reconnect.
      if (!required) this.retryAfter = Date.now() + 60_000;
    }
  }

  /** @param {NativePeer} peer @param {Session} session */
  async attach(peer, session) {
    const { path } = session;
    const { gatewayKey, params } = sessionTarget(session, this.runner);
    const current = this.sessions.get(path);
    if (current) {
      if (current !== params.sessionId) throw new InterruptedTurn();
      this.sessions.delete(path);
      this.sessions.set(path, current);
      return current;
    }
    const result = await peer.request(
      params.sessionId ? this.resume : 'session/new',
      params,
      Math.min(this.runner.timeout_seconds * 1000, 30_000),
    );
    const id = verifiedId(result, params.sessionId);
    if ([...this.sessions.values()].includes(id))
      throw new InterruptedTurn('ACP reused another conversation.');
    if (session.binding?.transport !== 'acp')
      await writeState(path, {
        runtime: this.runner.result_protocol,
        native_id: id,
        transport: 'acp',
        gateway_key: gatewayKey,
      });
    this.sessions.set(path, id);
    return id;
  }

  /** @param {Session & {signal:AbortSignal}} session */
  async run(session) {
    const { binding, signal, prompt } = session;
    const host = this.runner.result_protocol;
    // Existing --local session IDs are not Gateway keys. Keep using their exact IDs.
    if (host === 'openclaw' && binding && !binding.transport) return;
    /** @type {string|undefined} */
    let active;
    const abort = () => {
      if (active && this.peer && !this.peer.closed && !this.peer.closing)
        this.peer.send({ method: 'session/cancel', params: { sessionId: active } });
      void this.close();
    };
    signal.throwIfAborted();
    signal.addEventListener('abort', abort, { once: true });
    try {
      await this.makeRoom(session.path);
      signal.throwIfAborted();
      const peer = await this.connect(signal, this.verified || binding?.transport === 'acp');
      signal.throwIfAborted();
      if (!peer) {
        if (binding?.transport === 'acp')
          throw Error('ACP unavailable. Restore the host to resume this conversation.');
        return;
      }
      const id = await this.attach(peer, session);
      signal.throwIfAborted();
      await beginTurn(session.checkpoint, id, signal);
      active = id;
      const answer = await promptTurn(peer, id, { prompt, host });
      signal.throwIfAborted();
      return answer;
    } catch (error) {
      await this.close();
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }
}
