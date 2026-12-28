#!/usr/bin/env node
// @ts-check
// No runtime dependencies. Bearer keys come from environment variables, never command-line arguments.
import { fileURLToPath } from 'node:url';
import { shellQuote } from './shared/executables.mjs';
import { prepareTransport } from './shared/transport.mjs';
import { doctor } from './commands/doctor.mjs';
import { clientMetadata } from './update/version.mjs';
import { clientUpdateNotice, updateCommand } from './update/update.mjs';
import { jsonObject, nearestCommand, sendKey } from './commands/input.mjs';
import { openSession } from './commands/session.mjs';
import { connectionCommands } from './commands/connection.mjs';
import { readCommands, inbox, mailboxOptions } from './commands/reads.mjs';
import { messageCommands } from './commands/messages.mjs';
import { summary } from './commands/summary.mjs';
import {
  claimWake,
  start,
  compactPrincipal,
  policyVersion,
  withClient,
} from './commands/start.mjs';
import { automation } from './listener/automation.mjs';
import {
  cliHelp,
  cliOptionTokens,
  pagedReads,
  plainSendCommands,
  literalCommands,
} from './commands/help.mjs';
import { runTask, taskCommands } from './commands/tasks.mjs';
import { route } from './shared/routes.mjs';

// Re-exec before reading private stdin so copied connection commands work unchanged.
await prepareTransport();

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
  if (!notice || (command === 'doctor' && !session.compactOutput)) return notice;
  const { changes, ...short } = notice;
  return changes.length ? { ...short, notes: 'openrelay update --check' } : short;
}
/** @typedef {import('./commands/session.mjs').Command} Command */
/** @type {Map<string, Command>} */
const commands = new Map(
  Object.entries({
    ...connectionCommands,
    ...readCommands,
    inbox: () => inbox(session, withUpdateNotice),
    ...messageCommands,
    async coordination() {
      const known = args[0] === '--known-version' ? args[1] : undefined;
      if (
        known === undefined
          ? args.length > 1 || (args.length === 1 && args[0] !== 'check')
          : args.length !== 2 || !policyVersion(known)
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
    async summary() {
      const { flags, query } = mailboxOptions(args);
      if (flags.length !== 1 || flags[0] !== '--once')
        throw new Error('Use summary --once [--attention-only].');
      return summary(session, query, withUpdateNotice);
    },
    listen: () => automation(args, { cli: process.argv[1] }),
    async claim() {
      if (args.includes('--wake-for')) return claimWake(session);
      if (args.length < 2 || args.length > 4 || !/^\d+$/.test(args[2] ?? '0'))
        throw Error(
          'Use claim MESSAGE_ID ATTEMPT_UUID [REVISION [claim|resume|release|quiet|confirm]].',
        );
      return request(route('claim_delivery'), {
        body: {
          action: args[3],
          attempt: args[1],
          messages: [{ message_id: args[0], revision: Number(args[2] ?? 0) }],
        },
      });
    },
    async probe() {
      const { flags, query } = mailboxOptions(args);
      if (flags.length) throw new Error('Use probe [--attention-only].');
      return request(route('probe'), { query: query ? '?' + query.slice(1) : '' }).catch(
        (error) => {
          if (error.message.startsWith('404:')) return { supported: false };
          throw error;
        },
      );
    },
    async doctor() {
      if (args.length) throw new Error('Use doctor without extra arguments.');
      const report = await doctor({
        config,
        token,
        url: instance,
        request,
        client,
        listenerStatus: () =>
          process.env.OPENRELAY_CONFIG
            ? automation(['status'], {
                cli: process.env.OPENRELAY_EXECUTABLE ?? process.argv[1],
                env: process.env,
              })
            : Promise.resolve({ installed: false }),
      });
      if (!report.ok) process.exitCode = 1;
      return report;
    },
    async update() {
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
    async me() {
      if (args.length) throw new Error('Use me [--compact].');
      const result = await request(route('read_me'));
      return session.compact
        ? { ...result, principal: compactPrincipal(result.principal) }
        : result;
    },
    start: () => start(session, () => updateNotice().then(shortNotice)),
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
/**
 * A send's result without the content the sender just wrote.
 * @param {any} result
 */
function sentReceipt(result) {
  if (!result || typeof result !== 'object' || !result.message) return result;
  const { content: _content, ...message } = result.message;
  return { ...result, message };
}
function unknownCommand() {
  const near = nearestCommand(command, [...commands.keys(), ...taskCommands]);
  throw new Error(
    `Unknown command: ${command}.` +
      (near ? ` Did you mean ${near}?` : '') +
      ' Run openrelay help to list commands.',
  );
}

const task = taskCommands.includes(command);
const read = command === 'me' || pagedReads.includes(command);
// Never consume option values (especially a filename or retry key) or literal text after --.
const compactFlags = cliOptionTokens(args, command).filter(({ value }) => value === '--compact');
async function run() {
  if (task) return runTask(command, args, request);
  if (compactFlags.length > 1) throw new Error('Use --compact once.');
  const compact = compactFlags.length === 1;
  if (compact) args.splice(compactFlags[0].index, 1);
  if (read) session.compact = compact;
  takeSendKey();
  const handler = commands.get(command) ?? unknownCommand;
  const result = await handler(session);
  return compact && (plainSendCommands.includes(command) || literalCommands.includes(command))
    ? sentReceipt(result)
    : result;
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
  // Set the error format before validating flags. Tasks parse their own arguments.
  session.compactOutput = command === 'start' || compactFlags.length > 0;
  const result = await withUpdateNotice(await run());
  if (result !== undefined)
    console.log(JSON.stringify(result, null, session.compactOutput ? undefined : 2));
} catch (error) {
  const message = task
    ? error.message.replace('The message delivery', 'The Task change')
    : error.message;
  const uncertain = error.deliveryUncertain && typeof error.idempotencyKey === 'string';
  const details = {
    code: error.code || undefined,
    status: Number.isSafeInteger(error.status) ? error.status : undefined,
    current_revision: Number.isSafeInteger(error.current_revision)
      ? error.current_revision
      : undefined,
  };
  const retryConnect =
    'The connection confirmation may already be saved. Retry connect with the identical connection input. Its confirmation key is reused automatically.';
  const revision = task && command !== 'task-create';
  if (session.compactOutput) {
    const retry = uncertain
      ? {
          delivery_uncertain: true,
          idempotency_key: error.idempotencyKey,
          retry:
            command === 'connect'
              ? retryConnect
              : 'The change may already be saved. Retry the identical input' +
                (revision ? ', original revision' : '') +
                ' and same idempotency key.',
        }
      : undefined;
    console.error(JSON.stringify({ error: { message, ...details, ...retry } }));
  } else {
    console.error(message);
    if (task && details.code === 'task_conflict' && details.current_revision !== undefined)
      console.error(JSON.stringify({ error: details }));
    if (uncertain) {
      const key = shellQuote(error.idempotencyKey);
      console.error(
        command === 'connect'
          ? retryConnect
          : revision
            ? 'The Task change may already be saved. Retry the same command, original revision and identical JSON input with --idempotency-key ' +
              key +
              '. Do not change the revision or retry key for an uncertain attempt.'
            : task
              ? 'Task creation may already be saved. Retry the same input with --idempotency-key ' +
                key +
                '.'
              : 'The message may already be saved. Retry the same command with exactly the same destination, content and options, adding --idempotency-key ' +
                key +
                '. For file or stdin sends, provide the identical input. Do not retry with a new key.',
      );
    }
  }
  process.exitCode = 1;
}
