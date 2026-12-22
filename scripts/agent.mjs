#!/usr/bin/env node
// @ts-check
// No runtime dependencies. Bearer keys come from environment variables, never command-line arguments.
import { fileURLToPath } from 'node:url';
import { shellQuote } from './executables.mjs';
import { adoptLegacyEnvironment, relaunchWithProxy } from './client-transport.mjs';
import { doctor } from './doctor.mjs';
import { clientMetadata } from './client-version.mjs';
import { clientUpdateNotice, updateCommand } from './client-update.mjs';
import { jsonObject, nearestCommand, sendKey } from './cli-input.mjs';
import { openSession } from './cli-session.mjs';
import { connectionCommands } from './cli-connection.mjs';
import { readCommands, mailboxOptions } from './cli-reads.mjs';
import { messageCommands } from './cli-messages.mjs';
import { summary } from './cli-summary.mjs';
import { start, compactPrincipal, withClient } from './cli-start.mjs';
import { automation } from './automation.mjs';
import { cliHelp, cliOptionTokens, plainSendCommands, literalCommands } from './cli-help.mjs';
import { runTask, taskCommands } from './cli-tasks.mjs';
import { route } from './client-routes.mjs';

adoptLegacyEnvironment();
// Re-exec before reading private stdin so copied connection commands work unchanged.
await relaunchWithProxy();

const [command, ...args] = process.argv.slice(2);
// Help must work with broken/missing profiles and must never wait for stdin.
const help = cliHelp(process.argv.slice(2));
if (help !== null) {
  console.log(help);
  process.exit(0);
}
// The package wrapper answers --version itself; a standalone or source client answers here.
if (command === '--version' || command === 'version') {
  console.log((await clientMetadata()).version ?? 'unknown');
  process.exit(0);
}

const session = await openSession(command, args, fileURLToPath(import.meta.url)).catch((error) => {
  console.error(error.message);
  process.exit(1);
});
const { request, config, token, instance, profileIdentity, client } = session;
const updateNotice = async () =>
  clientUpdateNotice({ request, current: (await clientMetadata(client)).version }).catch(
    () => null,
  );
/**
 * Routine output names a newer release without its notes, which would otherwise repeat on every
 * call until the update: update --check (and update itself) still lists them.
 * @param {any} notice A client_update object, or null
 */
function shortNotice(notice) {
  if (!notice || command === 'doctor') return notice;
  const { changes, ...short } = notice;
  return changes.length ? { ...short, notes: 'openrelay update --check' } : short;
}
/** @typedef {import('./cli-session.mjs').Command} Command */
/** @type {Map<string, Command>} */
const commands = new Map(
  Object.entries({
    ...connectionCommands(session),
    ...readCommands(session),
    ...messageCommands(session),
    coordination: {
      run: async () => {
        const known = args[0] === '--known-version' ? args[1] : undefined;
        if (
          known === undefined
            ? args.length > 1 || (args.length === 1 && args[0] !== 'check')
            : args.length !== 2 || !/^[1-9]\d{0,8}$/.test(known)
        )
          throw new Error(
            'Use coordination or coordination check; coordination --known-version N prints only what changed since version N.',
          );
        if (known !== undefined) {
          // The version check while N is current, else only the sections changed since N. An
          // older server ignores since and sends the whole policy.
          const policy = await request(route('read_coordination'), { query: '?since=' + known });
          return withClient(session, policy, Number(known));
        }
        return withClient(
          session,
          await request(
            route(args[0] === 'check' ? 'read_coordination_version' : 'read_coordination'),
          ),
        );
      },
    },
    summary: {
      run: async () => {
        const { flags, query } = mailboxOptions(args);
        if (flags.length !== 1 || flags[0] !== '--once')
          throw new Error('Use summary --once [--attention-only].');
        return summary(session, query);
      },
    },
    listen: { run: async () => automation('listen', args, { cli: process.argv[1] }) },
    schedule: { run: async () => automation('schedule', args, { cli: process.argv[1] }) },
    probe: {
      run: async () => {
        const { flags, query } = mailboxOptions(args);
        if (flags.length) throw new Error('Use probe [--attention-only].');
        return request(route('probe'), { query: query ? '?' + query.slice(1) : '' }).catch(
          (error) => {
            if (error.message.startsWith('404:')) return { supported: false };
            throw error;
          },
        );
      },
    },
    doctor: {
      run: async () => {
        if (args.length) throw new Error('Use doctor without extra arguments.');
        const report = await doctor({
          config,
          token,
          url: instance,
          request,
          client,
          listenerStatus: () =>
            process.env.OPENRELAY_CONFIG
              ? automation('listen', ['status'], {
                  cli: process.env.OPENRELAY_EXECUTABLE ?? process.argv[1],
                  env: process.env,
                })
              : Promise.resolve({ installed: false }),
        });
        if (!report.ok) process.exitCode = 1;
        return report;
      },
    },
    update: {
      run: async () => {
        const automatic = args.length === 2 && args[0] === '--automatic';
        if (automatic && !profileIdentity())
          throw new Error('Automatic updates require the saved identity.');
        return updateCommand(automatic ? [] : args, {
          automatic,
          automaticVersion: automatic ? args[1] : undefined,
          request,
          current: (await clientMetadata(client)).version,
          distribution: client.distribution,
          entry: session.entry,
          executable: client.executable,
          instance,
          savedUrl: config.url,
          principalId: config.principal_id,
        });
      },
    },
    me: {
      read: true,
      run: async () => {
        if (args.length) throw new Error('Use me [--compact].');
        const result = await request(route('read_me'));
        return session.compact
          ? { ...result, principal: compactPrincipal(result.principal) }
          : result;
      },
    },
    start: { compact: true, run: () => start(session, () => updateNotice().then(shortNotice)) },
    ...Object.fromEntries(
      taskCommands.map((name) => [name, { task: true, run: () => runTask(name, args, request) }]),
    ),
  }),
);

// Replies, Team posts and edits parse their own options, including literal text after --.
function takeSendKey() {
  if (literalCommands.includes(command)) return;
  const keyAt = args.indexOf('--idempotency-key');
  if (keyAt === -1) return;
  if (!plainSendCommands.includes(command))
    throw new Error('--idempotency-key is available only on message-send commands.');
  if (args.lastIndexOf('--idempotency-key') !== keyAt)
    throw new Error('Use --idempotency-key KEY once.');
  session.sendKey = sendKey(args[keyAt + 1]);
  args.splice(keyAt, 2);
}
// Reads have no literal-text delimiter. Other commands leave everything after -- alone.
/** @param {boolean} read */
function takeCompactSwitch(read) {
  const end = read ? -1 : args.indexOf('--');
  const options = end === -1 ? args : args.slice(0, end);
  const at = options.indexOf('--compact');
  if (at === -1) return false;
  if (options.lastIndexOf('--compact') !== at) throw new Error('Use --compact once.');
  args.splice(at, 1);
  return true;
}
/**
 * A send's result without the content the sender just wrote.
 * @param {any} result
 */
function sentReceipt(result) {
  if (!result || typeof result !== 'object' || !result.message) return result;
  const { content: _content, ...message } = result.message;
  return { ...result, message };
}
/** @type {Command} */
const unknownCommand = {
  run: async () => {
    const near = nearestCommand(command, [...commands.keys()]);
    throw new Error(
      `Unknown command: ${command}.` +
        (near ? ` Did you mean ${near}?` : '') +
        ' Run openrelay help to list commands.',
    );
  },
};
/** Parse shared flags and report whether a post or edit needs a compact receipt. @param {Command} spec */
function takeSharedOptions(spec) {
  const compact = takeCompactSwitch(Boolean(spec.read));
  if (spec.read) session.compact = compact;
  else if (compact) session.compactOutput = true;
  takeSendKey();
  return compact && (plainSendCommands.includes(command) || literalCommands.includes(command));
}
async function run() {
  const spec = commands.get(command) ?? unknownCommand;
  session.compactOutput =
    spec.compact === true ||
    (Boolean(spec.read || spec.task) &&
      cliOptionTokens(args, command).some(({ value }) => value === '--compact'));
  if (spec.task) return spec.run();
  const receipt = takeSharedOptions(spec);
  if (args.length < (spec.minimum ?? 0))
    throw new Error('Missing arguments. Run this client with help.');
  return receipt ? sentReceipt(await spec.run()) : spec.run();
}
/** The commands that report client_update when the instance serves a newer CLI. */
const updateNotices = new Set([
  'me',
  'doctor',
  'inbox',
  'coordination',
  'summary',
  'probe',
  'tasks',
]);
/**
 * The result with client_update added when this CLI is outdated. Responses name the instance's
 * release, so a current CLI makes no extra request and its output stays unchanged.
 * @param {unknown} result
 */
async function withUpdateNotice(result) {
  if (!updateNotices.has(command) || result === undefined) return result;
  const notice = shortNotice(await updateNotice());
  if (!notice) return result;
  if (jsonObject(result)) return { ...result, client_update: notice };
  // A bare inbox keeps its message array; the notice goes to stderr as one JSON line.
  console.error(JSON.stringify({ client_update: notice }));
  return result;
}
try {
  const result = await withUpdateNotice(await run());
  if (result !== undefined)
    console.log(JSON.stringify(result, null, session.compactOutput ? undefined : 2));
} catch (error) {
  const task = taskCommands.includes(command);
  const message = task
    ? error.message.replace('The message delivery', 'The Task change')
    : error.message;
  const uncertain = error.deliveryUncertain && typeof error.idempotencyKey === 'string';
  if (session.compactOutput) {
    console.error(
      JSON.stringify({
        error: {
          message,
          ...(error.code ? { code: error.code } : {}),
          ...(Number.isSafeInteger(error.status) ? { status: error.status } : {}),
          ...(Number.isSafeInteger(error.current_revision)
            ? { current_revision: error.current_revision }
            : {}),
          ...(uncertain
            ? {
                delivery_uncertain: true,
                idempotency_key: error.idempotencyKey,
                retry:
                  'The change may already be saved. Retry the identical input, original revision and same idempotency key; do not create a new key.',
              }
            : {}),
        },
      }),
    );
  } else {
    console.error(message);
    if (task && error.code === 'task_conflict' && Number.isSafeInteger(error.current_revision))
      console.error(
        JSON.stringify({
          error: {
            code: error.code,
            status: error.status,
            current_revision: error.current_revision,
          },
        }),
      );
    if (uncertain) {
      const key = shellQuote(error.idempotencyKey);
      console.error(
        command === 'connect'
          ? 'The connection confirmation may already be saved. Retry connect with the identical connection input; its confirmation key is reused automatically.'
          : task
            ? 'The Task change may already be saved. Retry the same command, original revision and identical JSON input with --idempotency-key ' +
              key +
              '. Do not change the revision or retry key for an uncertain attempt.'
            : 'The message may already be saved. Retry the same command with exactly the same destination, content and options, adding --idempotency-key ' +
              key +
              '. For file or stdin sends, provide the identical input. Do not retry with a new key.',
      );
    }
  }
  process.exitCode = 1;
}
