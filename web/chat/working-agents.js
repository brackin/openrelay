// @ts-check
/** @import { Message } from '../types.js' */
// Agents working on a request, as GET /browser/working reports them: each entry on this page's
// clock, and the words Chat shows for them. Pure: no DOM and no requests.

/** A status worth showing: its trimmed text, or null. @param {unknown} value */
const statusText = (value) => (typeof value === 'string' && value.trim()) || null;

/**
 * One agent in the response, and one conversation's agents, earliest pickup first.
 * @typedef {{ principal_id: string, name: string, avatar?: string | null, since: string, expires_at: string, topic_root_id?: string | null, status?: string | null, status_at?: string | null }} WorkingRecord
 * @typedef {{ thread_id: string, agents: WorkingRecord[] }} WorkingThread
 * An agent working, on this page's clock: when it picked the request up and when the entry ends,
 * with since kept on the server's clock to compare with message times (and postsFrom when a
 * conversation-scoped status outlasts an interim reply), the reply thread it picked the request
 * up in, if any, and what it said it is doing, if anything.
 * @typedef {{ id: string, name: string, avatar: string | null, since: number, postsFrom: number, pickedAt: number, expiresAt: number, topic: string | null, status: string | null }} WorkingAgent
 */

/** @param {WorkingRecord} record @param {number} since */
const postsFrom = (record, since) => {
  const at = typeof record?.status_at === 'string' ? Date.parse(record.status_at) : NaN;
  return Number.isFinite(at) && at > since ? at : since;
};
/**
 * One agent on this page's clock, or null when malformed. The entry ends expires_at − server_time
 * after the response arrived, and was picked up server_time − since before it arrived, so the
 * two clocks never need to agree.
 * @param {WorkingRecord} record @param {{ server: number, receivedAt: number }} clock
 * @returns {WorkingAgent | null}
 */
function workingAgent(record, { server, receivedAt }) {
  const since = Date.parse(record?.since),
    expires = Date.parse(record?.expires_at);
  if (typeof record?.principal_id !== 'string' || !Number.isFinite(since + expires)) return null;
  return {
    id: record.principal_id,
    name: typeof record.name === 'string' ? record.name : '',
    avatar: typeof record.avatar === 'string' ? record.avatar : null,
    since,
    postsFrom: postsFrom(record, since),
    pickedAt: receivedAt - (server - since),
    expiresAt: receivedAt + (expires - server),
    topic: typeof record.topic_root_id === 'string' ? record.topic_root_id : null,
    status: statusText(record.status),
  };
}
/**
 * Each conversation's working agents from a response received at receivedAt, on this page's
 * clock. Malformed entries are left out.
 * @param {{threads:WorkingThread[],server_time:string}} response @param {number} receivedAt @returns {Map<string, WorkingAgent[]>}
 */
export function workingEntries(response, receivedAt) {
  /** @type {Map<string, WorkingAgent[]>} */
  const threads = new Map();
  const server = Date.parse(response?.server_time);
  if (!Number.isFinite(server) || !Array.isArray(response?.threads)) return threads;
  for (const thread of response.threads) {
    if (typeof thread?.thread_id !== 'string' || !Array.isArray(thread.agents)) continue;
    const agents = thread.agents
      .map((record) => workingAgent(record, { server, receivedAt }))
      .filter((agent) => agent !== null);
    if (agents.length) threads.set(thread.thread_id, agents);
  }
  return threads;
}
/**
 * A loaded reply ends only that sender's pickup in its own conversation. The same message
 * can occur in the sidebar and the transcript, and pages can arrive out of order.
 * @param {WorkingAgent[]} agents @param {number} now @param {Iterable<Message>} [messages]
 */
export function stillWorking(agents, now, messages = []) {
  // The server reports one pickup per agent and conversation, in display order.
  /** @type {Map<string, WorkingAgent>} */
  const active = new Map();
  for (const agent of agents) if (agent.expiresAt > now) active.set(agent.id, agent);
  for (const { sender_id, created_at } of messages) {
    const agent = active.get(sender_id);
    if (agent && Date.parse(created_at) >= agent.postsFrom) active.delete(sender_id);
    if (!active.size) break;
  }
  return [...active.values()];
}
/**
 * "Muse", "Muse and Grok Bot", "Muse, Grok Bot and Codex", then "Muse, Grok Bot and 2 others".
 * @param {string[]} names
 */
export function workingNames(names) {
  if (names.length <= 2) return names.join(' and ');
  const rest = names.length === 3 ? names[2] : `${names.length - 2} others`;
  return `${names[0]}, ${names[1]} and ${rest}`;
}
/**
 * "Muse is working", "Muse and Grok Bot are working"; with a verb, "Muse is replying".
 * @param {string[]} names @param {string} [verb]
 */
export function workingSentence(names, verb = 'working') {
  return workingNames(names) + (names.length === 1 ? ' is ' : ' are ') + verb;
}
/**
 * What the line says: one agent's own status as a phrase ending in "…", such as "Comparing flight
 * options…", or "Working" when it set none or several agents work.
 * @param {WorkingAgent[]} agents
 */
export function workingLabel(agents) {
  const status = agents.length === 1 ? agents[0].status : null;
  if (!status) return 'Working';
  return /[!?…]$/.test(status) ? status : status.replace(/\.+$/, '') + '…';
}
/** How long an agent has worked: "", "8s", "42s", "1m 05s". @param {number} ms */
export function workingFor(ms) {
  const seconds = Math.floor(ms / 1000);
  if (!(seconds >= 1)) return '';
  if (seconds < 60) return seconds + 's';
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
}
