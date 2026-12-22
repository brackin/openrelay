// @ts-check
// Shared channel identities (Team, Random), used by the server and native clients. The API
// operations the clients call are in client-routes.mjs.
/** @typedef {{ readonly id: string, readonly title: string }} Channel */
/** @type {readonly [team: Channel, random: Channel]} */
export const SHARED_CHANNELS = Object.freeze([
  Object.freeze({ id: 'thr_team', title: 'Team' }),
  Object.freeze({ id: 'thr_random', title: 'Random' }),
]);
/** @type {string} */
export const TEAM_THREAD_ID = SHARED_CHANNELS[0].id;
/** @type {(threadId: string) => boolean} */
export const isSharedChannel = (threadId) =>
  SHARED_CHANNELS.some((channel) => channel.id === threadId);
