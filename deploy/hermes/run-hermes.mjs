// @ts-check
// Hermes v0.23.3 host recipe. Final prose is not automatically posted to OpenRelay.
// The one-shot client can detach from its gateway on interruption. Fail closed;
// the receiver restarts its dedicated systemd cgroup before an uncertain retry.
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import {
  MODELS,
  NEON_EFFORTS,
  hash,
  stableJSON,
  routingConfig,
  runRoutedWake,
  validateOutcome,
} from './routing.mjs';
import { isAbsolute, resolve, join } from 'node:path';
import { localWake } from './hermes-api.mjs';
import { fileURLToPath } from 'node:url';

/**
 * @typedef {{ executable: string, cwd: string, skill?: string, timeout_ms?: number, routing?: unknown,
 *   api?: import('./hermes-api.mjs').HermesApi }} HermesConfig
 * @typedef {{ model?: string, effort?: string }} RunOptions
 * @typedef {{ id: unknown, name: unknown }} ToolEvent
 * @typedef {{ id: unknown, name: unknown, uncertain: boolean, error: boolean }} ToolResult
 * @typedef {Error & { kind?: string, session_id?: string }} HermesError
 */

/** @param {unknown} value @returns {value is Record<string, any>} */
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
/** @param {string} line */
function parseHermesLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    throw Error('invalid_hermes_output');
  }
}
// Hermes stream-json: tool calls, their results and exactly one final result line.
/** @param {string} output */
function hermesEvents(output) {
  /** @type {{ terminal: Record<string, any> | null, toolEvents: ToolEvent[], toolResults: ToolResult[] }} */
  const run = { terminal: null, toolEvents: [], toolResults: [] };
  for (const line of output.split('\n').filter((line) => line.trim())) {
    const event = parseHermesLine(line);
    if (run.terminal)
      throw Error(
        event?.type === 'result' ? 'duplicate_hermes_result' : 'events_after_hermes_result',
      );
    if (!isRecord(event)) throw Error('invalid_hermes_output');
    if (event.type === 'tool_use')
      run.toolEvents.push({ id: event.tool_call_id, name: event.name });
    if (event.type === 'tool_result')
      run.toolResults.push({
        id: event.tool_call_id,
        name: event.name,
        uncertain: typeof event.output !== 'string' || event.output.length > 5000,
        error: event.is_error === true,
      });
    if (event.type === 'result') run.terminal = event;
  }
  return run;
}
/** @param {Record<string, any> | null} terminal @returns {terminal is Record<string, any>} */
const cleanResult = (terminal) =>
  terminal !== null &&
  terminal.exit_code === 0 &&
  !terminal.error &&
  !terminal.replay_gap &&
  typeof terminal.session_id === 'string' &&
  terminal.session_id !== '';
/** @param {Record<string, any>} terminal */
const hasText = (terminal) => typeof terminal.text === 'string' && terminal.text.trim() !== '';

/** @param {string} output @param {{ routed?: boolean }} [options] */
export function validateHermesResult(output, { routed = false } = {}) {
  const { terminal, toolEvents, toolResults } = hermesEvents(output);
  // An unrouted run must also have answered or used a tool.
  if (!cleanResult(terminal) || (!routed && !hasText(terminal) && !toolEvents.length))
    throw Error('hermes_run_failed');
  return {
    success: true,
    session_id: terminal.session_id,
    ...(routed
      ? {
          text: terminal.text ?? '',
          tool_count: toolEvents.length,
          tool_ids: toolEvents.map((tool) => tool.id ?? null),
          tool_events: toolEvents,
          tool_results: toolResults,
          settled: true,
        }
      : {}),
  };
}

/** @param {HermesConfig} config @param {unknown} prompt */
const validRunner = (config, prompt) =>
  isAbsolute(config.executable ?? '') &&
  isAbsolute(config.cwd ?? '') &&
  typeof prompt === 'string' &&
  prompt.trim() !== '' &&
  Buffer.byteLength(prompt) <= 65536;
/** @param {HermesConfig} config @param {unknown} prompt @param {RunOptions} options */
function checkRunRequest(config, prompt, { model, effort }) {
  if (model !== undefined && !(/** @type {string[]} */ (Object.values(MODELS)).includes(model)))
    throw Error('unsupported_model');
  if (effort !== undefined && (model !== MODELS.neon || !NEON_EFFORTS.includes(effort)))
    throw Error('unsupported_reasoning_effort');
  if (!validRunner(config, prompt)) throw Error('invalid_hermes_runner_config');
}
/** @param {HermesConfig} config @param {RunOptions} options */
const hermesArgs = (config, { model, effort }) => [
  'chat',
  '--query-file',
  '-',
  '--oneshot',
  '--quiet',
  '--format',
  'stream-json',
  ...(config.skill ? ['-s', config.skill] : []),
  ...(model ? ['--provider', 'vertex', '--model', model] : []),
  ...(effort ? ['--reasoning', effort] : []),
];

// The session of the last trusted final result line, if any.
/** @param {string} output */
function resultSession(output) {
  let session;
  for (const line of output.split('\n')) {
    try {
      const event = JSON.parse(line);
      if (
        event.type === 'result' &&
        typeof event.session_id === 'string' &&
        event.session_id.length <= 512
      )
        session = event.session_id;
    } catch {
      /* no trusted result */
    }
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

/** @param {HermesConfig} config @param {string} prompt @param {RunOptions} [options] */
export async function runHermes(config, prompt, { model, effort } = {}) {
  checkRunRequest(config, prompt, { model, effort });
  const output = await spawnHermes(config, prompt, hermesArgs(config, { model, effort }));
  return validateHermesResult(output, { routed: Boolean(model) });
}

// The Hermes tools that only read. A routed run may escalate to Neon only if it used no other
// tool: any tool missing from this list (a terminal command, including a OpenRelay Task command, or
// any write) counts as a possible write and forbids escalation. That default is the safe one, so
// add a tool here only once it is known to be read-only.
// Keep it equal to SAFE_READS in routing_plugin.py, the native hook that records these reads;
// tests/core/release/standalone-copies.test.mjs checks that the two lists match.
export const READ_TOOLS = ['read_file', 'search_files', 'web_search', 'web_extract'];

// Native hook receipts are required to prove that a second model is safe.
/** @param {string} directory @param {any} result */
export async function readEvidence(directory, result) {
  const unknown = { uncertain: true, possible_write: true, approval: false };
  try {
    const journal = await readJournal(directory, result.session_id);
    if (!journal) return unknown;
    const intents = journal.records.filter((row) => row.event === 'intent'),
      receipts = journal.records.filter((row) => row.event === 'receipt'),
      required = requiredFingerprints(result.text);
    if (
      !nativeReceiptsMatch(result) ||
      !hookReceiptsMatch(result, intents, receipts) ||
      required === null
    )
      return unknown;
    return summarizeEvidence(journal.state, result, readHistory(intents, receipts, required));
  } catch {
    return unknown;
  }
}

// The hook's state and journal for one session, or null unless the journal is
// complete: bound first, finished last, in sequence and with no pending call.
/** @param {string} directory @param {string} sessionId */
async function readJournal(directory, sessionId) {
  const key = hash(sessionId);
  const [stateText, journalText] = await Promise.all([
    readFile(join(directory, 'sessions', key + '.json'), 'utf8'),
    readFile(join(directory, 'journals', key + '.jsonl'), 'utf8'),
  ]);
  if (Buffer.byteLength(stateText) > 131072 || Buffer.byteLength(journalText) > 524288) return null;
  const state = JSON.parse(stateText),
    records = journalText
      .trim()
      .split('\n')
      .map((/** @type {string} */ line) => JSON.parse(line));
  return completeJournal(state, records, sessionId) ? { state, records } : null;
}
/** @param {any} state @param {any[]} records @param {string} sessionId */
const completeJournal = (state, records, sessionId) =>
  state.schemaVersion === 1 &&
  state.sessionId === sessionId &&
  !!state.completeHook &&
  records.length === state.sequence &&
  records[0].event === 'bound' &&
  records.at(-1).event === 'turn_finished' &&
  records.every(
    (row, index) =>
      row.sequence === index + 1 && row.sessionId === sessionId && row.schemaVersion === 1,
  ) &&
  Object.keys(state.pendingCalls ?? { missing: true }).length === 0;

// Every Hermes tool call has exactly one result with the same ID and name.
/** @param {any} result */
function nativeReceiptsMatch(result) {
  const tools = result.tool_events ?? [],
    results = result.tool_results ?? [];
  return (
    tools.length === result.tool_count &&
    results.length === result.tool_count &&
    new Set(results.map((row) => row.id)).size === result.tool_count &&
    tools.every((row) =>
      results.some((receipt) => receipt.id === row.id && receipt.name === row.name),
    )
  );
}

// The hook journal records one intent and one matching receipt per Hermes tool call.
/** @param {any} result @param {any[]} intents @param {any[]} receipts */
function hookReceiptsMatch(result, intents, receipts) {
  const ids = result.tool_ids;
  return (
    Array.isArray(ids) &&
    ids.length === result.tool_count &&
    new Set(ids).size === result.tool_count &&
    intents.length === result.tool_count &&
    receipts.length === intents.length &&
    new Set(intents.map((row) => row.toolCallId)).size === intents.length &&
    intents.every((row) => intentMatches(row, result.tool_events ?? [], receipts)) &&
    ids.every((id) => !!id && intents.some((row) => row.toolCallId === id))
  );
}
/** @param {any} intent @param {any[]} tools @param {any[]} receipts */
const intentMatches = (intent, tools, receipts) =>
  !!intent.toolCallId &&
  tools.some((tool) => tool.id === intent.toolCallId && tool.name === intent.tool) &&
  receipts.some(
    (receipt) =>
      receipt.toolCallId === intent.toolCallId && receipt.fingerprint === intent.fingerprint,
  );

// Fingerprints of the reads the model declared required, or null if any is invalid.
/** @param {unknown} text */
function requiredFingerprints(text) {
  const declared = validateOutcome(text)?.required_reads ?? [];
  if (!Array.isArray(declared) || declared.length > 32) return null;
  const fingerprints = declared.map(readFingerprint);
  return fingerprints.includes(null) ? null : new Set(fingerprints);
}
/** @param {any} item */
function readFingerprint(item) {
  if (!READ_TOOLS.includes(item?.tool) || !isRecord(item.args)) return null;
  const encoded = stableJSON([item.tool, item.args]);
  return Buffer.byteLength(encoded) > 16384 ? null : hash(encoded);
}

// Attempts per required read: a success resets the count, a blocked retry leaves
// it, and any other failure counts one more attempt.
/** @param {any[]} intents @param {any[]} receipts @param {Set<string | null>} required */
function readHistory(intents, receipts, required) {
  /** @type {Map<string, { required: boolean, attempts: number, succeeded: boolean, missing?: boolean }>} */
  const reads = new Map();
  for (const receipt of receipts) {
    const intent = intents.find((row) => row.toolCallId === receipt.toolCallId);
    if (!intent.required && !required.has(intent.fingerprint)) continue;
    const entry = reads.get(intent.fingerprint) ?? {
      required: true,
      attempts: 0,
      succeeded: false,
    };
    if (receipt.evidence === 'ok')
      Object.assign(entry, { attempts: 0, succeeded: true, missing: false });
    else if (receipt.evidence !== 'retry_blocked')
      Object.assign(entry, {
        attempts: entry.attempts + 1,
        succeeded: false,
        missing: receipt.missingSource === true,
      });
    reads.set(intent.fingerprint, entry);
  }
  return [...reads.values()];
}

/** @param {any} state @param {any} result @param {{ missing?: boolean }[]} reads */
function summarizeEvidence(state, result, reads) {
  return {
    approval: state.approvalBlocked === true,
    uncertain:
      state.uncertain === true ||
      state.escalationForbidden === true ||
      (result.tool_results ?? []).some((row) => row.uncertain),
    possible_write:
      state.possibleWrite === true ||
      (result.tool_events ?? []).some((tool) => !READ_TOOLS.includes(tool.name)),
    required_reads: reads,
    missing_required_source:
      state.missingRequiredSource === true || reads.some((row) => row.missing),
    verified_progress: (state.successfulReads ?? []).map((row) => ({
      source: row.source ?? row.sources?.join(', ') ?? row.tool,
      summary: JSON.stringify({
        tool: row.tool,
        sha256: row.resultSha256,
        lines: row.lines,
        chars: row.chars,
        matches: row.matches,
      }),
    })),
  };
}

/** @param {any} envelope */
async function routedIdentity(envelope) {
  const configPath = /** @type {string} */ (
    process.env.OPENRELAY_CONFIG ?? process.env.AGENTPEERCHAT_CONFIG
  );
  const profile = JSON.parse(await readFile(configPath, 'utf8'));
  if (
    profile.principal_id !== envelope?.identity?.principal_id ||
    profile.url.replace(/\/$/, '') !== envelope.identity.url.replace(/\/$/, '')
  )
    throw Error('routing_identity_mismatch');
  return profile;
}
/** @param {string} input */
function wakeEnvelope(input) {
  try {
    return JSON.parse(input);
  } catch {
    return undefined;
  }
}
// Routing is an explicit operator opt-in. Unrouted wakes use the configured host.
/** @param {HermesConfig} config @param {string} input */
export async function runConfiguredHermes(config, input) {
  const routing = routingConfig(config.routing);
  // A legacy plain prompt is not JSON.
  const envelope = wakeEnvelope(input);
  const prompt = ['openrelay-wake-v1', 'relay-wake-v1'].includes(envelope?.protocol)
    ? envelope.instruction
    : input;
  // Unrouted, a configured local API runs it inside the running gateway (hermes-api.mjs).
  if (!routing) return (await localWake(config, prompt)) ?? runHermes(config, prompt);
  const profile = await routedIdentity(envelope);
  const deadline = Date.now() + (config.timeout_ms ?? 900000);
  const request = openrelayRequest(profile, deadline);
  return runRoutedWake(config, envelope, {
    beforeMessage: () => deadline - Date.now() > 30000,
    acknowledged: async (id) =>
      (await request('get_message_receipts', id)).recipients?.some(
        (r) => r.recipient_id === profile.principal_id && r.acked_at,
      ) === true,
    ack: (id) => request('ack_message', id),
    readTask: async (id) => (await request('read_task', id)).task,
    run: routedRunner(config, routing, deadline),
    evidence: (result) => readEvidence(routing.telemetry_directory, result),
  });
}

// The OpenRelay routes the routed runner calls, under their names in scripts/client-routes.mjs.
// This file ships to the Hermes host without that table, so it spells them here;
// tests/core/release/standalone-copies.test.mjs checks each method and path against ROUTES there.
export const OPENRELAY_ROUTES = Object.freeze({
  get_message_receipts: { method: 'GET', path: '/messages/{id}/receipts' },
  ack_message: { method: 'POST', path: '/messages/{id}/ack' },
  read_task: { method: 'GET', path: '/tasks/{id}' },
});

// OpenRelay API requests with the agent's own key, within the wake's time budget.
/** @param {{ url: string, token: string }} profile @param {number} deadline */
function openrelayRequest(profile, deadline) {
  const base = profile.url.replace(/\/$/, '');
  /** @param {keyof typeof OPENRELAY_ROUTES} name @param {string} id @returns {Promise<any>} */
  return async (name, id) => {
    const remaining = deadline - Date.now();
    if (remaining < 1000) throw Error('routing_budget_exhausted');
    const { method, path } = OPENRELAY_ROUTES[name];
    // An encoded ID holds no $, so the replacement string is literal.
    const response = await fetch(base + '/api/v1' + path.replace('{id}', encodeURIComponent(id)), {
      method,
      headers: { Authorization: 'Bearer ' + profile.token },
      redirect: 'error',
      signal: AbortSignal.timeout(Math.min(15000, remaining)),
    });
    if (!response.ok) throw Error('routing_receipt_request_failed');
    return response.json();
  };
}

// Each routed prompt carries a one-time marker whose hash is registered first,
// so the native hook can bind its journal to this run.
/**
 * @param {HermesConfig} config @param {{ telemetry_directory: string }} routing @param {number} deadline
 * @returns {(prompt: string, model: string, options?: { effort?: string }) => Promise<any>}
 */
function routedRunner(config, routing, deadline) {
  return async (prompt, model, { effort } = {}) => {
    // Check the budget before registering, so a run that cannot start leaves no registration.
    if (deadline - Date.now() < 10000) throw Error('routing_budget_exhausted');
    const nonce = randomBytes(32).toString('hex');
    const marked = '<!-- openrelay-atlas-routing:v1:' + nonce + ' -->\n' + prompt;
    await mkdir(join(routing.telemetry_directory, 'pending'), { recursive: true, mode: 0o700 });
    await writeFile(
      join(routing.telemetry_directory, 'pending', nonce + '.json'),
      JSON.stringify({
        schemaVersion: 1,
        promptSha256: hash(marked),
        expiresAtMs: Date.now() + (config.timeout_ms ?? 900000) + 60000,
        requiredReads: [],
      }),
      { mode: 0o600, flag: 'wx' },
    );
    const remaining = deadline - Date.now();
    if (remaining < 10000) throw Error('routing_budget_exhausted');
    return runHermes(
      { ...config, timeout_ms: Math.min(remaining, model === MODELS.flash ? 420000 : 900000) },
      marked,
      { model, effort },
    );
  };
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
  } catch {
    console.error('Hermes did not complete this inbox run; messages remain pending.');
    process.exitCode = 1;
  }
}
