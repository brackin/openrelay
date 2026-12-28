// @ts-check
// Headless native hosts retain their own sessions; mailbox state stays separate.
import { spawn } from 'node:child_process';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { InterruptedTurn } from './native-peer.mjs';
import { runnerPipes } from './context.mjs';
import { forwardWorkerStops, signalWorker } from './process.mjs';

/** @import {Binding, Checkpoint, NativeRecipe} from './native-runtime.mjs' */
/**
 * @typedef {{ runner:NativeRecipe, env:NodeJS.ProcessEnv, root:string, signal:AbortSignal,
 *    prompt:string, binding:Binding|null, checkpoint?:Checkpoint, save:(binding:Binding)=>Promise<void> }} HostTurn
 * @typedef {{ type:string, sessionID?:string,
 *   part?:{tool?:string, state?:{error?:string},reason?:string,text?:string} }} OpenCodeEvent
 * @typedef {{type:string,exit_code?:number,error?:unknown,replay_gap?:boolean,session_id?:string,text?:string}} HermesEvent
 */

// OpenCode emits one JSON event per line. Persist the first session ID immediately,
// but do not report a completed turn until both the process and the save succeed.
/** @param {Binding|null} binding @param {HostTurn['save']} save */
function openCodeStream(binding, save) {
  /** @type {OpenCodeEvent[]} */
  const events = [];
  let tail = '';
  let saved = Promise.resolve();
  /** @param {string} line */
  function accept(line) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    events.push(event);
    if (!event?.sessionID || binding) return;
    const session = { native_id: event.sessionID, runtime: 'opencode' };
    binding = session;
    saved = Promise.resolve().then(() => save(session));
    // The child may still be writing when save fails. Check the rejection at close.
    saved.catch(() => {});
  }
  return {
    /** @param {string} chunk */
    append(chunk) {
      const lines = (tail + chunk).split('\n');
      tail = lines.pop() ?? '';
      for (const line of lines) accept(line);
    },
    async finish() {
      if (tail) accept(tail);
      await saved;
      return { events, binding };
    },
  };
}

/** @param {{events:OpenCodeEvent[],binding:Binding|null}} result */
function openCodeAnswer({ events, binding }) {
  if (
    events.some(
      (e) =>
        e.type === 'error' ||
        (e.part?.tool && /permission.*(denied|reject)/i.test(e.part.state?.error || '')),
    )
  )
    throw Error('OpenCode failed or denied required tools; messages remain pending.');
  if (!binding?.native_id || events.some((e) => e.sessionID && e.sessionID !== binding.native_id))
    throw Error('OpenCode session identity changed.');
  const text = events
    .filter((e) => e.type === 'text')
    .map((e) => e.part?.text || '')
    .join('\n')
    .trim();
  if (!text || !events.some((e) => e.type === 'step_finish' && e.part?.reason === 'stop'))
    throw Error('OpenCode did not report successful completion.');
  return text;
}
/** @param {string} output @param {Binding} binding */
function openClawAnswer(output, binding) {
  /** @type {{meta?:{aborted?:boolean,stopReason?:string,agentMeta?:{sessionId?:string}},payloads?:{text?:string}[]}} */
  let result;
  try {
    result = JSON.parse(output);
  } catch {
    throw Error('OpenClaw returned invalid output.');
  }
  const meta = result?.meta;
  if (
    !meta ||
    meta.aborted ||
    meta.stopReason === 'error' ||
    meta.agentMeta?.sessionId !== binding.native_id
  )
    throw Error('OpenClaw did not complete this native session.');
  const text = (result.payloads || [])
    .map((p) => p.text || '')
    .join('\n')
    .trim();
  if (!text) throw Error('OpenClaw returned no answer.');
  return text;
}
/** @param {string} line @returns {HermesEvent} */
function hermesEvent(line) {
  try {
    const event = JSON.parse(line);
    if (event && typeof event === 'object' && !Array.isArray(event)) return event;
  } catch {}
  throw Error('Hermes returned invalid output.');
}
/** @param {HermesEvent|undefined} result @param {boolean} usedTool @param {string} text @returns {result is HermesEvent & {session_id:string}} */
function hermesCompleted(result, usedTool, text) {
  if (!result || result.exit_code !== 0 || result.error || result.replay_gap) return false;
  return typeof result.session_id === 'string' && result.session_id !== '' && (usedTool || !!text);
}
/** @param {string} output */
function hermesAnswer(output) {
  /** @type {HermesEvent | undefined} */
  let result;
  let usedTool = false;
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    const event = hermesEvent(line);
    if (result) throw Error('Hermes returned trailing output after result.');
    if (event.type === 'tool_use') usedTool = true;
    if (event.type === 'result') result = event;
  }
  const text = typeof result?.text === 'string' ? result.text.trim() : '';
  if (!hermesCompleted(result, usedTool, text))
    throw Error('Hermes did not complete this native turn.');
  return { session_id: result.session_id, text: text || '[openrelay:no-reply]' };
}

/** @returns {Promise<string>}
 * @param {HostTurn} options @param {string[]} argv @param {{stdin:string,stream:ReturnType<typeof openCodeStream>|null}} input
 */
function runHost({ runner, env, signal }, argv, { stdin, stream }) {
  if (signal?.aborted)
    throw Object.assign(Error('Receiver stopped before native acceptance.'), { started: false });
  return new Promise((resolve, reject) => {
    const child = spawn(runner.argv[0], argv, {
      cwd: runner.cwd,
      env: { ...env, PWD: runner.cwd },
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    // A one-shot host can finish while a tool still holds its output pipe.
    // Use the independent runner's bounded drain and private process group.
    const { forceStop, failure } = runnerPipes(child);
    let stdout = '',
      failed = false;
    /** @type {NodeJS.Timeout | undefined} */
    let kill;
    const stop = () => {
      if (kill) return;
      failed = true;
      kill = setTimeout(forceStop, 2000).unref();
      try {
        signalWorker(child, 'SIGTERM');
      } catch {
        forceStop();
      }
    };
    const stopForwarding = forwardWorkerStops(stop);
    const timer = setTimeout(stop, runner.timeout_seconds * 1000);
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (failed) return;
      stdout += chunk;
      if (stdout.length > 2 * 1024 * 1024) return stop();
      stream?.append(chunk);
    });
    child.on('error', () => {
      failed = true;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(kill);
      signal?.removeEventListener('abort', stop);
      if (kill) forceStop();
      stopForwarding();
      const cleanup = failure();
      if (cleanup) return reject(cleanup);
      if (code === 0 && !failed) return resolve(stdout);
      const error = Error('Native host failed; messages remain pending.');
      reject(Object.assign(error, { started: child.pid !== undefined }));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  });
}

/** @param {HostTurn} options */
async function openCodeTurn(options) {
  const { runner, binding, checkpoint, prompt, save } = options;
  const stream = openCodeStream(binding, save);
  const argv = [
    'run',
    '--dir',
    runner.cwd,
    '--format',
    'json',
    ...(binding?.native_id ? ['--session', binding.native_id] : []),
  ];
  if (checkpoint?.save) await checkpoint.save({ phase: 'running', native_id: binding?.native_id });

  let result;
  try {
    await runHost(options, argv, { stdin: prompt, stream });
  } finally {
    // An interrupted session also needs its binding before the listener retries.
    result = await stream.finish();
  }
  return openCodeAnswer(result);
}

/** @param {HostTurn} options */
async function openClawTurn(options) {
  const { runner, root, checkpoint, prompt, save } = options;
  const binding = options.binding ?? { native_id: randomUUID(), runtime: runner.result_protocol };
  await save(binding);
  await mkdir(join(root, 'inputs'), { recursive: true, mode: 0o700 });
  const inputFile = join(root, 'inputs', randomUUID() + '.txt');
  try {
    await writeFile(inputFile, prompt, { mode: 0o600 });
    const argv = [
      'agent',
      '--local',
      '--json',
      '--session-id',
      binding.native_id,
      '--message-file',
      inputFile,
      ...(runner.agent_id ? ['--agent', runner.agent_id] : []),
      '--timeout',
      String(runner.timeout_seconds),
    ];
    if (checkpoint?.save)
      await checkpoint.save({ phase: 'running', native_id: binding?.native_id });
    const output = await runHost(options, argv, { stdin: '', stream: null });
    return openClawAnswer(output, binding);
  } finally {
    await rm(inputFile, { force: true });
  }
}
/** @param {HostTurn} options */
async function hermesTurn(options) {
  const { checkpoint, prompt, save } = options;
  const argv = [
    'chat',
    '--query-file',
    '-',
    '--oneshot',
    '--quiet',
    '--format',
    'stream-json',
    '-s',
    'openrelay',
  ];
  if (checkpoint?.save) await checkpoint.save({ phase: 'running' });
  const output = await runHost(options, argv, { stdin: prompt, stream: null });
  const { session_id, text } = hermesAnswer(output);
  await save({ native_id: session_id, runtime: 'hermes' });
  return text;
}
/** @type {Partial<Record<NativeRecipe['result_protocol'],(options:HostTurn)=>Promise<string>>>} */
const cliTurns = { opencode: openCodeTurn, openclaw: openClawTurn, hermes: hermesTurn };
/** @returns {Promise<string>}
 * @param {HostTurn} options
 */
export async function hostCliTurn(options) {
  const { checkpoint } = options;
  if (checkpoint?.phase === 'running') throw new InterruptedTurn();
  const turn = cliTurns[options.runner.result_protocol];
  if (!turn) throw Error('Unsupported native host runtime.');
  try {
    return await turn(options);
  } catch (error) {
    // A host that never started accepted nothing, so the message can run after a repair.
    if (error.started === false) await checkpoint?.save?.({ phase: 'queued' });
    throw error;
  }
}
