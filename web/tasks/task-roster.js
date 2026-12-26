// @ts-check
import { profileIcon } from '../chat/conversation-view.js';
import { threadMetadataPath } from '../chat/chat-people.js';
import { taskOwnerSymbol } from './task-cards.js';

function personVersion(p) {
  return [p.id, p.active, p.name, p.avatar];
}

export function taskDirectory({ directoryReady, getPeople, getThread }, getIdentity) {
  const people = () =>
    directoryReady() ? [...getPeople().values()].filter((person) => Boolean(person.active)) : [];
  const name = (/** @type {string | null} */ id) => {
    if (!id) return 'Unassigned';
    const identity = getIdentity();
    return getPeople().get(id)?.name || (id === identity?.id && identity.name) || 'Team member';
  };
  const me = () => getIdentity()?.id;
  const who = (/** @type {string | null} */ id) => (id === me() ? 'you' : name(id));
  /** @param {string | null} id */
  const personLabel = (id) => {
    const label = who(id);
    return label.charAt(0).toUpperCase() + label.slice(1);
  };
  /** @param {string | null} id */
  const face = (id, available = false) => {
    if (!id) return taskOwnerSymbol(available);
    const person = getPeople().get(id);
    const node = person ? profileIcon(person) : taskOwnerSymbol();
    node.dataset.taskFace = id;
    node.setAttribute('aria-hidden', 'true');
    return node;
  };
  const version = () => JSON.stringify([...getPeople().values()].map(personVersion));
  return { people, name, who, personLabel, face, getThread, me, version };
}

// A task linked to a conversation can be assigned to its active members or the owner.
// An open draft may predate the sidebar. A direct metadata read supersedes that snapshot.
function rosterVersion(roster, current) {
  return JSON.stringify(
    [roster, current?.members ?? current?.participants].map((list) => list?.map(personVersion)),
  );
}

/** @param {{threadId?:string,fields:ReturnType<typeof import('./task-editor.js').taskFields>,
 * api:(path:string)=>Promise<any>, people:()=>any[], getThread:(id:string)=>any, isCurrent:()=>boolean, isBusy:()=>boolean, pending:()=>boolean}} options */
export function editorRoster({
  fields,
  threadId,
  api,
  people,
  getThread,
  isCurrent,
  isBusy,
  pending,
}) {
  let previous = '',
    loading = false;
  let cachedVersion;
  function populate(roster, thread) {
    const members = thread?.members ?? thread?.participants;
    if (!roster.length || (threadId && !members)) return false;
    const ids = new Set(
      members?.filter((p) => p.active !== 0 && p.active !== false).map((p) => p.id),
    );
    const eligible = roster.filter(
      (p) => p.active && (!threadId || p.kind === 'owner' || ids.has(p.id)),
    );
    const signature = JSON.stringify(eligible.map((p) => [p.id, p.name, p.avatar, p.kind]));
    if (previous !== signature) fields.refreshPeople(eligible);
    previous = signature;
    return true;
  }

  async function loadRoster() {
    loading = true;
    try {
      const thread = threadId ? api(threadMetadataPath(threadId)) : null;
      const [data, info] = await Promise.all([api('/principals'), thread]);
      if (!isCurrent() || pending()) return;
      populate(data.items, info?.thread);
    } catch {
      if (isCurrent()) fields.unavailable();
    } finally {
      loading = false;
    }
  }
  function useCachedRoster(reload) {
    const roster = people(),
      current = threadId && getThread(threadId);
    // After a rejected save a direct metadata read can be newer than the sidebar.
    // Don't replace that list with the same stale cached snapshot.
    const version = rosterVersion(roster, current);
    if (!reload && version === cachedVersion) return true;
    cachedVersion = version;
    return !reload && populate(roster, current);
  }
  return (reload = false) => {
    if (loading || pending() || (!reload && isBusy())) return;
    if (!useCachedRoster(reload)) void loadRoster();
  };
}
