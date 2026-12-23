// @ts-check
// Hermes v0.23.3 host recipe. Final prose is not automatically posted to OpenRelay.
// The one-shot client can detach from its gateway on interruption. Fail closed;
// the receiver restarts its dedicated systemd cgroup before an uncertain retry.
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { localWake } from './hermes-api.mjs';
import { fileURLToPath } from 'node:url';

/**
 * @typedef {{ executable: string, cwd: string, skill?: string, timeout_ms?: number, routing?: { enabled?: boolean },
 *   api?: import('./hermes-api.mjs').HermesApi }} HermesConfig
 * @typedef {Error & { kind?: string, session_id?: string }} HermesError
 */

/** @param {string} line */
function hermesEvent(line) {
  try {
    const event = JSON.parse(line);
    return event && typeof event === 'object' && !Array.isArray(event) ? event : null;
  } catch {
    return null;
  }
}

/** @param {Record<string, unknown>} result @param {boolean} usedTool */
function completed(result, usedTool) {
  return (
    result.exit_code === 0 &&
    !result.error &&
    !result.replay_gap &&
    typeof result.session_id === 'string' &&
    result.session_id !== '' &&
    (usedTool || (typeof result.text === 'string' && result.text.trim() !== ''))
  );
}

// A successful stream ends with exactly one result and includes a response or a tool call.
/** @param {string} output */
export function validateHermesResult(output) {
  let result;
  let usedTool = false;
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    const event = hermesEvent(line);
    if (!event) throw Error('invalid_hermes_output');
    if (result)
      throw Error(
        event.type === 'result' ? 'duplicate_hermes_result' : 'events_after_hermes_result',
      );
    if (event.type === 'tool_use') usedTool = true;
    if (event.type === 'result') result = event;
  }
  if (!result || !completed(result, usedTool)) throw Error('hermes_run_failed');
  return { success: true, session_id: result.session_id };
}

// An interrupted stream may still identify a session waiting for approval.
/** @param {string} output */
function resultSession(output) {
  let session;
  for (const line of output.split('\n')) {
    const event = hermesEvent(line);
    if (
      event?.type === 'result' &&
      typeof event.session_id === 'string' &&
      event.session_id.length <= 512
    )
      session = event.session_id;
  }
  return session;
}
// Exit 3 waits for an approval or clarification. Keep the original native session
// so its approval can be resumed.
/** @param {number | null} code @param {string} output */
function exitError(code, output) {
  if (code !== 3) return Error('hermes_failed');
  /** @type {HermesError} */
  const error = Error('hermes_approval_or_clarification_pending');
  error.kind = 'approval_pending';
  const session = resultSession(output);
  if (session !== undefined) error.session_id = session;
  return error;
}

// Runs one Hermes one-shot process and resolves its output. A timeout, a stop
// signal to this process or oversized output stops it; any failed exit rejects.
/** @param {HermesConfig} config @param {string} prompt @param {string[]} args @returns {Promise<string>} */
async function spawnHermes(config, prompt, args) {
  const child = spawn(config.executable, args, {
    cwd: config.cwd,
    env: process.env,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  /** @type {Buffer[]} */
  const chunks = [];
  let bytes = 0,
    failed = false;
  /** @type {NodeJS.Timeout | undefined} */ let killTimer;
  const stop = () => {
    failed = true;
    child.kill('SIGTERM');
    killTimer ??= setTimeout(() => child.kill('SIGKILL'), 5000);
    killTimer.unref();
  };
  const timer = setTimeout(stop, config.timeout_ms ?? 900000);
  timer.unref();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  child.stdout.on('data', (chunk) => {
    bytes += chunk.length;
    if (bytes > 8 * 1024 * 1024) stop();
    else chunks.push(chunk);
  });
  child.stdin.on('error', () => {});
  child.stdin.end(prompt);
  try {
    const [code] = await once(child, 'close').catch(() => {
      throw Error('hermes_unavailable');
    });
    const output = Buffer.concat(chunks).toString('utf8');
    if (code !== 0 || failed) throw exitError(code, output);
    return output;
  } finally {
    clearTimeout(timer);
    clearTimeout(killTimer);
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
  }
}

/** @param {HermesConfig} config @param {string} prompt */
export async function runHermes(config, prompt) {
  if (
    !isAbsolute(config.executable ?? '') ||
    !isAbsolute(config.cwd ?? '') ||
    typeof prompt !== 'string' ||
    !prompt.trim() ||
    Buffer.byteLength(prompt) > 65536
  )
    throw Error('invalid_hermes_runner_config');
  const args = ['chat', '--query-file', '-', '--oneshot', '--quiet', '--format', 'stream-json'];
  if (config.skill) args.push('-s', config.skill);
  return validateHermesResult(await spawnHermes(config, prompt, args));
}

// Legacy recipes pass a plain prompt. Envelope recipes include a separate mailbox snapshot.
/** @param {string} input */
function wakePrompt(input) {
  try {
    const envelope = JSON.parse(input);
    if (['openrelay-wake-v1', 'relay-wake-v1'].includes(envelope?.protocol))
      return envelope.instruction;
  } catch {
    // Plain text is the default.
  }
  return input;
}

const retiredRouting =
  'Remove the routing block after reconciling pending Hermes runs. See deploy/hermes/README.md.';
/** @param {HermesConfig} config @param {string} input */
export async function runConfiguredHermes(config, input) {
  // An enabled selector could have unfinished work in its old ledger. Never silently replay it.
  if (config.routing !== undefined && config.routing?.enabled !== false)
    throw Error(retiredRouting);
  const prompt = wakePrompt(input);
  return (await localWake(config, prompt)) ?? runHermes(config, prompt);
}

/** @param {AsyncIterable<Buffer>} stdin */
async function readPrompt(stdin) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stdin) {
    bytes += chunk.length;
    if (bytes > 262144) throw Error('prompt_too_large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const prompt = await readPrompt(process.stdin);
    const config = JSON.parse(await readFile(process.argv[2], 'utf8'));
    console.log(JSON.stringify(await runConfiguredHermes(config, prompt)));
  } catch (error) {
    if (error instanceof Error && error.message === retiredRouting) console.error(retiredRouting);
    console.error('Hermes did not complete this inbox run. Messages remain pending.');
    process.exitCode = 1;
  }
}
