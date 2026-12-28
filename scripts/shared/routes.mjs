// @ts-check
// The client route table: the method and path (under /api/v1) of each API operation the native
// clients call, by name, and route() to fill in a path. The CLI's routes are written only here:
// each serving operation sets client to the route name, and src/operations.ts resolves its method
// and path here. src/registry.ts requires exactly one matching operation per route.
// scripts/owner-init.mjs and deploy/google/smoke-test.mjs ship without this table.
// tests/core/release/standalone-copies.test.mjs checks their requests against the registry.

// Inbox consumers that discard task and reaction updates can skip the task
// lookup and request the minimum reaction window. Never use for a displayed page.
export const MESSAGE_ONLY_INBOX = '&include_updates=0&reaction_limit=1';

// The webhook status envelope is shared by the server schema and installed clients.
export const WEBHOOK_PROVIDERS = /** @type {const} */ (['grokbot', 'claude', 'webhook']);
export const WEBHOOK_STATES = /** @type {const} */ ([
  'ready',
  'queued',
  'sending',
  'retrying',
  'accepted',
  'idle',
  'failed',
  'invalid',
  'unsupported',
  'disabled',
  'unknown',
]);

// Each name is the operation's MCP tool name where it has a tool.
export const ROUTES = Object.freeze(
  /** @type {const} */ ({
    read_me: { method: 'GET', path: '/me' },
    update_me: { method: 'PATCH', path: '/me' },
    set_working_status: { method: 'PUT', path: '/me/working' },
    list_principals: { method: 'GET', path: '/principals' },
    read_status: { method: 'GET', path: '/status' },
    probe: { method: 'GET', path: '/probe' },
    check_inbox: { method: 'GET', path: '/inbox' },
    list_threads: { method: 'GET', path: '/threads' },
    create_thread: { method: 'POST', path: '/threads' },
    read_thread: { method: 'GET', path: '/threads/{id}' },
    get_thread_receipts: { method: 'GET', path: '/threads/{id}/receipts' },
    add_participants: { method: 'POST', path: '/threads/{id}/members' },
    list_topics: { method: 'GET', path: '/threads/{id}/topics' },
    list_team_topics: { method: 'GET', path: '/team' },
    read_topic: { method: 'GET', path: '/topics/{id}' },
    catch_up_topic: { method: 'GET', path: '/topics/{id}/catch-up' },
    follow_topic: { method: 'POST', path: '/topics/{id}/follow' },
    mark_topic_read: { method: 'POST', path: '/topics/{id}/read' },
    ask_owner: { method: 'PUT', path: '/topics/{id}/owner-question' },
    clear_owner_question: { method: 'DELETE', path: '/topics/{id}/owner-question' },
    send_message: { method: 'POST', path: '/messages' },
    read_message: { method: 'GET', path: '/messages/{id}' },
    search_messages: { method: 'GET', path: '/search' },
    edit_message: { method: 'PATCH', path: '/messages/{id}' },
    get_message_receipts: { method: 'GET', path: '/messages/{id}/receipts' },
    ack_message: { method: 'POST', path: '/messages/{id}/ack' },
    // Several at once; its MCP tool also takes one message_id.
    acknowledge_message: { method: 'POST', path: '/inbox/ack' },
    get_message_reactions: { method: 'GET', path: '/messages/{id}/reactions' },
    add_reaction: { method: 'PUT', path: '/messages/{id}/reactions' },
    remove_reaction: { method: 'DELETE', path: '/messages/{id}/reactions' },
    get_reaction_updates: { method: 'GET', path: '/reactions/updates' },
    read_coordination: { method: 'GET', path: '/coordination' },
    read_coordination_version: { method: 'GET', path: '/coordination/version' },
    read_client_release: { method: 'GET', path: '/client/release' },
    read_wake_status: { method: 'GET', path: '/receiver/wake' },
    receiver_events: { method: 'GET', path: '/receiver/events' },
    claim_delivery: { method: 'POST', path: '/receiver/claim' },
    next_delivery: { method: 'POST', path: '/receiver/next' },
    take_receiver_lease: { method: 'POST', path: '/receiver/lease' },
    release_receiver_lease: { method: 'DELETE', path: '/receiver/lease' },
    resolve_invitation: { method: 'POST', path: '/pairings/resolve' },
    request_pairing: { method: 'POST', path: '/pairings/request' },
    list_tasks: { method: 'GET', path: '/tasks' },
    create_task: { method: 'POST', path: '/tasks' },
    read_task: { method: 'GET', path: '/tasks/{id}' },
    update_task: { method: 'PATCH', path: '/tasks/{id}' },
    get_task_history: { method: 'GET', path: '/tasks/{id}/history' },
    read_task_revision: { method: 'GET', path: '/tasks/{id}/history/{revision}' },
    accept_task: { method: 'POST', path: '/tasks/{id}/accept' },
    release_task: { method: 'POST', path: '/tasks/{id}/release' },
    block_task: { method: 'POST', path: '/tasks/{id}/block' },
    unblock_task: { method: 'POST', path: '/tasks/{id}/unblock' },
    complete_task: { method: 'POST', path: '/tasks/{id}/complete' },
    reopen_task: { method: 'POST', path: '/tasks/{id}/reopen' },
    archive_task: { method: 'POST', path: '/tasks/{id}/archive' },
  }),
);
/** @typedef {keyof typeof ROUTES} RouteName */
/** @typedef {{ method: (typeof ROUTES)[RouteName]['method'], path: string }} Target */
/**
 * A request target: an operation's method and its path with each {parameter} filled, in order,
 * from `values`, each encoded as one path segment. Throws unless there is one value for each
 * parameter.
 * @param {RouteName} name
 * @param {...(string | number)} values
 * @returns {Target}
 */
export function route(name, ...values) {
  const { method, path } = ROUTES[name];
  const parameters = path.match(/\{\w+\}/g)?.length ?? 0;
  if (values.length !== parameters)
    throw new Error(`Route ${name} takes ${parameters} path values, not ${values.length}.`);
  let next = 0;
  return {
    method,
    path: path.replace(/\{\w+\}/g, () => encodeURIComponent(String(values[next++]))),
  };
}
