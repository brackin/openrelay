// Example for an MCP host with a shared, durable credential store. All local
// processes using one grant must choose the same path in a private directory.
// Neither the lock nor the crash marker contains the token.
import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { lockCursor, readState, writeState } from '../../scripts/shared/private-state.mjs';

/** @param {string} token */
const fingerprint = (token) => createHash('sha256').update(token).digest('hex');

/** Read and replace the complete credential pair under a per-grant lock.
 * exchange makes exactly one token request. save must commit atomically.
 * A host on multiple machines needs these same operations in a shared database.
 * @template {{access_token:string,refresh_token:string}} Pair
 * @param {string} path
 * @param {string} observedToken
 * @param {{load:()=>Promise<Pair>,exchange:(token:string)=>Promise<Pair>,save:(rotated:Pair)=>Promise<void>}} store
 */
export async function refreshGrant(path, observedToken, { load, exchange, save }) {
  const unlock = await lockCursor(path);
  const marker = path + '.refreshing';
  try {
    const current = await load();
    if (current.refresh_token !== observedToken) return current;
    const digest = fingerprint(observedToken);
    if ((await readState(marker))?.digest === digest)
      throw Error(
        'An earlier rotation may have succeeded. Reconnect before refreshing this grant.',
      );
    await writeState(marker, { digest });
    const rotated = await exchange(observedToken);
    if (!rotated?.access_token || !rotated.refresh_token || rotated.refresh_token === observedToken)
      throw Error('No replacement credential pair. Reconnect this grant.');
    await save(rotated);
    await rm(marker, { force: true });
    return rotated;
  } finally {
    await unlock();
  }
}
