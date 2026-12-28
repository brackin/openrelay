// @ts-check
import { profileIcon } from '../chat/conversation-view.js';
import { threadMetadataPath } from '../chat/chat-people.js';
import { taskOwnerSymbol } from './task-cards.js';

/** @import { Person, Thread } from '../types.js' */
/** @typedef {{directoryReady:()=>boolean,getPeople:()=>Map<string, Person>,getThread:(id:string)=>Thread|undefined,conversationTitle:(thread:Thread)=>string}} DirectorySource */
/** @typedef {ReturnType<typeof taskDirectory>} TaskDirectory */
/** @param {Person} p */
function personVersion(p) {
  return [p.id, p.active, p.name, p.avatar];
}

/** @param {DirectorySource} source @param {()=>{id:string,name?:string}|undefined} getIdentity */
export function taskDirectory(
  { directoryReady, getPeople, getThread, conversationTitle },
  getIdentity,
) {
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
  return { people, name, who, personLabel, face, getThread, conversationTitle, me, version };
}

// A task linked to a conversation can be assigned to its active members or the owner.
// An open draft may predate the sidebar. A direct metadata read supersedes that snapshot.
/** @param {Person[]} roster @param {Thread|undefined} current */
function rosterVersion(roster, current) {
  return JSON.stringify([
    current?.title,
    roster.map(personVersion),
    (current?.members ?? current?.participants)?.map(personVersion),
  ]);
}

/** @param {{threadId?:string|null,fields:ReturnType<typeof import('./task-editor.js').taskFields>,
 * api:(path:string)=>Promise<any>, people:TaskDirectory["people"], getThread:TaskDirectory["getThread"], isCurrent:()=>boolean, isBusy:()=>boolean, pending:()=>boolean}} options */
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
  /** @type {string|undefined} */
  let cachedVersion;
  /** @param {Person[]} roster @param {Thread|undefined} thread */
  function populate(roster, thread) {
    const members = thread?.members ?? thread?.participants;
    if (!roster.length || (threadId && !members)) return false;
    const ids = new Set(
      members?.filter((p) => p.active !== 0 && p.active !== false).map((p) => p.id),
    );
    const eligible = roster.filter(
      (p) => p.active && (!threadId || p.kind === 'owner' || ids.has(p.id)),
    );
    const signature = JSON.stringify([
      thread?.title,
      eligible.map((p) => [p.id, p.name, p.avatar, p.kind]),
    ]);
    if (previous !== signature) fields.refreshPeople(eligible, thread);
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
  /** @param {boolean} reload */
  function useCachedRoster(reload) {
    const roster = people(),
      current = threadId ? getThread(threadId) : undefined;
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
