// @ts-check
// Codex startup, conversation recovery and workspace skill verification.
import { InterruptedTurn } from './native-peer.mjs';
import { writeState } from '../shared/private-state.mjs';
/** @import { NativePeer } from './native-peer.mjs' */
/** @import { Session, HostTurn, HostItem, CompletedItem, Checkpoint } from './native-runtime.mjs' */
/** @typedef {{cwd:string,peerId:string}} Workspace */
/** @typedef {Session & {marker:string,fresh?:boolean}} Input */

// Startup and discovery must not inherit a full model turn's time budget.
/** @param {NativePeer} p @param {string} method @param {object} params */
export const preflight = (p, method, params) =>
  p.request(
    method,
    params,
    Math.min(p.timeout ?? 30000, method.startsWith('thread/') ? 30_000 : 15_000),
  );
/** @param {HostTurn} turn */
export const finalText = (turn) =>
  (turn.items || [])
    .filter((i) => i.type === 'agentMessage')
    .map((i) => i.text || '')
    .join('\n')
    .trim();

/** @param {HostItem[]|undefined} items */
function userInput(items) {
  const content = items?.find((item) => item.type === 'userMessage')?.content;
  return Array.isArray(content) ? content.find((item) => item?.type === 'text')?.text : content;
}

// Only an exact echo from this turn can shorten the wait for a missing
// turn/start response. Untagged streamed items cannot establish that identity.
/** @param {HostTurn} turn @param {CompletedItem[]} items @param {string} prompt */
export function earlyCompletion(turn, items, prompt) {
  if (!turn.id) return;
  const text =
    userInput(turn.items) ??
    userInput(items.filter((event) => event.turnId === turn.id).map((event) => event.item));
  if (text === prompt) return 'exact';
  const header = text?.split(/\r?\n/, 1)[0];
  if (header?.startsWith('[OpenRelay message ') && !prompt.startsWith(header + '\n'))
    return 'stale';
}

/** @param {HostTurn} turn @param {CompletedItem[]} items */
export function completedTurn(turn, items) {
  if (turn.status !== 'completed') throw Error('Codex turn ended ' + turn.status + '.');
  if (turn.items?.length) return turn;
  return {
    ...turn,
    items: items
      .filter((event) => !event.turnId || event.turnId === turn.id)
      .map((event) => event.item),
  };
}

/** @param {NativePeer} p @param {string} threadId @param {{marker:string,checkpoint?:Checkpoint,fresh?:boolean}} options */
async function codexHistory(p, threadId, { marker, checkpoint, fresh }) {
  // Only the drain that created the durable queued receipt can omit a full
  // transcript. Every acceptance writes 'running' before sending the prompt.
  if (fresh && checkpoint?.phase === 'queued') return undefined;
  const turnId = checkpoint?.native_turn_id;
  // A crash between native completion and result persistence is resolved from the exact thread.
  /** @type {{thread:{id?:string,turns?:HostTurn[]}}} */
  let history;
  try {
    history = await preflight(p, 'thread/read', { threadId, includeTurns: true });
  } catch (e) {
    if (!e.message.includes('(-32601)')) throw e;
    return undefined;
  }
  if (history.thread.id && history.thread.id !== threadId) throw new InterruptedTurn();
  const legacy = marker.replace('[OpenRelay message ', '[AgentPeerChat message ');
  return (history.thread.turns || []).find((turn) => {
    if (turnId && turn.id !== turnId) return false;
    // The receiver writes the marker as the first line of its prompt. A quoted
    // marker in a peer message, tool output or another text block is not a turn.
    const text = userInput(turn.items);
    if (typeof text !== 'string') return false;
    const header = text.split(/\r?\n/, 1)[0];
    return header === marker || header === legacy;
  });
}

/** @param {NativePeer} p @param {string} cwd */
async function codexSkill(p, cwd) {
  /** @type {{data?:{skills?:{name:string,path:string,enabled?:boolean}[]}[]}} */
  const skillList = await preflight(p, 'skills/list', {
    cwds: [cwd],
    forceReload: true,
  });
  const installed = (skillList.data || [])
    .flatMap((group) => group.skills || [])
    .filter((s) => s.enabled !== false);
  const skill = installed.find((s) => s.name === 'openrelay');
  if (!skill?.path) throw Error('Install the Relay skill in this Codex host before receiving.');
  return skill;
}

/** @param {NativePeer} p @param {Pick<Session,'binding'|'path'|'checkpoint'>} options @param {Workspace} workspace */
async function codexSession(p, { binding, path, checkpoint }, { cwd, peerId }) {
  if (checkpoint?.native_id && checkpoint.native_id !== binding?.native_id)
    throw new InterruptedTurn();
  if (!binding) {
    const result = await preflight(p, 'thread/start', { cwd, ephemeral: false });
    binding = { native_id: result.thread.id, runtime: 'codex' };
  } else if (binding.peer_id === peerId) {
    return binding;
  } else {
    await preflight(p, 'thread/resume', { threadId: binding.native_id, cwd });
  }
  binding.peer_id = peerId;
  binding.process_id = p.child.pid;
  binding.resumed = true;
  await writeState(path, binding);
  return binding;
}

// Only a new turn needs a skill. Start discovery in parallel with a new
// session, but check an existing receipt's exact history before doing work.
/** @param {NativePeer} peer @param {Input} session @param {string} cwd */
function discoverFresh(peer, session, cwd) {
  if (session.checkpoint?.phase === 'running' || (session.binding && !session.fresh)) return;
  const discovery = codexSkill(peer, cwd);
  // Opening the session can fail or recover a result before discovery settles.
  discovery.catch(() => {});
  return discovery;
}

/** @param {NativePeer} peer @param {Input} session @param {Workspace} workspace */
export async function prepareCodex(peer, session, workspace) {
  const opening = codexSession(peer, session, workspace);
  const discovery = discoverFresh(peer, session, workspace.cwd);
  const binding = await opening;
  const existing = await codexHistory(peer, binding.native_id, session);
  const recovered = existing?.status === 'completed' && finalText(existing);
  if (recovered) return recovered;
  if (existing || session.checkpoint?.phase === 'running') throw new InterruptedTurn();
  const skill = await (discovery ?? codexSkill(peer, workspace.cwd));
  return { binding, skill };
}
