// HTTP dispatch order is authoritative. MCP, OpenAPI and the CLI use the
// operations from this table, excluding the HTTP-only fallbacks and gates.
import { ROUTES } from '../scripts/client-routes.mjs';
import { otherPushRequests, pushOperations } from './push';
import { browserEvents } from './realtime';
import { ownerPairingOperations, pairingOperations } from './pairing';
import { fail } from './security';
import { receiverFallback, receiverOperations } from './receiver';
import { legacyWakeOperations, otherAgentWakeMethods } from './wake-routes';
import { coordinationOperations } from './coordination';
import { clientReleaseOperations } from './client-release';
import { identityOperations, publicOperations } from './identity-routes';
import { agentOperations } from './agent-routes';
import { adminOperations } from './admin-routes';
import { teamOperations } from './team';
import { rootAccess, topicOperations } from './topics';
import { closedTopicOperations } from './closed-topics';
import { ownerQuestionOperations } from './owner-questions';
import { threadOperations } from './thread-routes';
import { channelOperations } from './custom-channels';
import { ensureSharedChannels } from './channels';
import { browserReadOperations } from './browser-reads';
import { workingOperations, workingStatusOperations } from './agent-working';
import { notificationOperations, otherNotificationMethods } from './browser-notifications';
import { reactionOperations } from './reactions';
import { nativeWakeOperations, otherNativeWakeMethods } from './native-wake';
import { eventWakeOperations, otherEventWakeMethods } from './mcp-events';
import { messageOperations } from './message-routes';
import { browserEditOperations, messageEditOperations } from './message-edits';
import { acknowledgmentOperations } from './acknowledgments';
import type { Auth, Context, Method, Operation, Refusals, SignedIn } from './operations';
import { taskFallback, taskOperations } from './tasks';

type Result = Response | null | Promise<Response | null>;
/** A gate, fallback or method refusal. Only operations have a match function. */
export type Route = { method: Method | '*'; path: string | RegExp; errors?: Refusals } & (
  | { auth: 'public'; run: (c: Context, id: string) => Result }
  | { auth: Exclude<Auth, 'public'>; run: (c: SignedIn, id: string) => Result }
);
export type Table = (Route | Operation)[];

/** The HTTP API under /api/v1. */
export const routes: Table = [
  // There is no agent push stream. Installed clients fall back to periodic checks
  // on exactly this 501 realtime_unavailable, here and from /realtime/ticket.
  {
    method: 'GET',
    path: '/events',
    auth: 'public',
    run: () => fail(501, 'realtime_unavailable', 'This deployment uses periodic receiving.'),
  },
  ...pairingOperations,
  ...publicOperations,
  // Every later request is signed in, including one that ends in 404.
  ...clientReleaseOperations,
  // These browser, reaction and task routes run before shared-channel enrollment.
  ...browserReadOperations,
  ...browserEditOperations,
  ...workingOperations,
  ...notificationOperations,
  {
    method: '*',
    path: /^\/browser\/notifications(?:\/read)?$/,
    auth: 'browser',
    run: otherNotificationMethods,
  },
  ...reactionOperations,
  ...taskOperations,
  { method: '*', path: /^\/tasks(?:\/|$)/, auth: 'signed-in', run: taskFallback },
  // Every request that reaches this point enrolls the instance in its shared channels.
  {
    method: '*',
    path: /^/,
    auth: 'signed-in',
    run: (c) => {
      c.channels = ensureSharedChannels(c.env);
      return null;
    },
  },
  ...teamOperations,
  ...channelOperations,
  ...topicOperations,
  ...closedTopicOperations,
  ...ownerQuestionOperations,
  // Any other method on a topic path: the topic must exist before the path is refused.
  {
    method: '*',
    path: /^\/topics\/([^/]+)(?:\/(?:follow|read|catch-up|closed|owner-question))?$/,
    auth: 'signed-in',
    run: ({ env, p }, rootId) => {
      rootAccess(env, rootId, p);
      fail(404, 'not_found', 'Topic endpoint not found.');
    },
  },
  // Wake settings refuse any other method once the Agent is found.
  ...nativeWakeOperations,
  {
    method: '*',
    path: /^\/agents\/([^/]+)\/native-wake(?:\/retry)?$/,
    auth: 'owner',
    run: otherNativeWakeMethods,
  },
  ...eventWakeOperations,
  {
    method: '*',
    path: /^\/agents\/([^/]+)\/event-wake(?:\/retry)?$/,
    auth: 'owner',
    run: otherEventWakeMethods,
  },
  ...workingStatusOperations,
  ...coordinationOperations,
  {
    method: '*',
    path: /^\/coordination(?:\/|$)/,
    auth: 'signed-in',
    run: () => fail(404, 'not_found', 'Coordination endpoint not found.'),
  },
  ...pushOperations,
  { method: '*', path: /^\/push\//, auth: 'browser', run: otherPushRequests },
  browserEvents,
  ...ownerPairingOperations,
  ...receiverOperations,
  { method: '*', path: /^\/receiver\/(?:lease|direct)$/, auth: 'signed-in', run: receiverFallback },
  ...legacyWakeOperations,
  { method: '*', path: '/receiver/wake', auth: 'signed-in', run: otherAgentWakeMethods },
  // Legacy owner wake refuses any other method before looking up the Agent.
  {
    method: '*',
    path: /^\/agents\/[^/]+\/wake(?:\/config|\/test)?$/,
    auth: 'owner',
    run: () => fail(405, 'method_not_allowed', 'Unsupported webhook operation.'),
  },
  ...agentOperations,
  ...identityOperations,
  ...adminOperations,
  ...threadOperations,
  ...messageOperations,
  ...messageEditOperations,
  ...acknowledgmentOperations,
];

export const operations = routes.filter((route): route is Operation => 'match' in route);

/** Refuses a client route table that drifts from `ops`. Exactly one operation serves each route: at its
 * method and path, marked with its name by clientRoute(), and with a tool of that name if it has one.
 * Every operation marked with a client route is in the table. */
export function checkClientRoutes(
  table: Readonly<Record<string, { method: string; path: string }>>,
  ops: readonly Operation[],
) {
  for (const [name, { method, path }] of Object.entries(table)) {
    const found = ops.filter((op) => op.method === method && op.path === path);
    const op = found[0];
    if (
      found.length !== 1 ||
      op?.client !== name ||
      (op.tool !== undefined && op.tool.name !== name)
    )
      throw new Error(
        `Client route ${name} (${method} ${path}) is not one registered operation of that name.`,
      );
  }
  for (const op of ops)
    if (op.client !== undefined && !Object.hasOwn(table, op.client))
      throw new Error(
        `${op.method} ${op.path} serves client route ${op.client}, which is not in the table.`,
      );
}
// The clients call each route in ROUTES. Checked as the registry loads, so a drifted table stops
// the server and fails its tests.
checkClientRoutes(ROUTES, operations);
