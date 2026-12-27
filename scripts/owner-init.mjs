// @ts-check
// Owner creation on a fresh deploy: uses the setup secret and returns a private sign-in link.
// It ships in the server release without scripts/shared/routes.mjs, so it spells the three API
// paths it calls; tests/core/release/standalone-copies.test.mjs checks them against the registry.
import { readFile, open, lstat, mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes, randomUUID, createHash } from 'node:crypto';

/**
 * The instance origin: HTTPS, or HTTP only on this host, with no credentials, query or fragment.
 * @param {string} url
 */
function ownerOrigin(url) {
  const parsed = new URL(url);
  if (
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    !(
      parsed.protocol === 'https:' ||
      (parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname))
    )
  )
    throw new Error('Use the deployed HTTPS instance URL.');
  return parsed.href.replace(/\/$/, '');
}
/**
 * A POST with a JSON body, or a GET; either with the key, if given.
 * @param {object | undefined} body
 * @param {string | undefined} key
 */
const requestInit = (body, key) => ({
  method: body ? 'POST' : 'GET',
  headers: {
    ...(body ? { 'Content-Type': 'application/json' } : {}),
    ...(key ? { Authorization: 'Bearer ' + key } : {}),
  },
  body: body ? JSON.stringify(body) : undefined,
});
/** @param {unknown} value @returns {value is Record<string,unknown>} */
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
/**
 * A call's JSON result. An instance that is still starting may answer without JSON, or with a
 * status that does not yet say whether it is initialized.
 * @param {Response} r
 * @param {string} path
 */
async function apiResult(r, path) {
  let d;
  try {
    d = await r.json();
  } catch {
    throw Object.assign(new Error('Instance API is not ready yet.'), { status: r.status });
  }
  if (!r.ok)
    throw Object.assign(new Error('Owner initialization ' + path + ' returned ' + r.status), {
      status: r.status,
    });
  if (!object(d) || (path === '/status' && typeof d.initialized !== 'boolean'))
    throw new Error('Instance API is not ready yet.');
  return d;
}
/** Reads are retried for a minute while the instance starts; writes and refused access are not.
 * @param {{status?:number}} error @param {object|undefined} body @param {number} deadline
 */
const retryable = (error, body, deadline) =>
  !body && Date.now() < deadline && !(error.status && [400, 401, 403].includes(error.status));
/**
 * The instance's API, called as GET (or POST with a body) with an optional key.
 * @param {string} origin
 */
const ownerApi =
  (origin) =>
  /** @type {(path: string, body?: object, key?: string) => Promise<Record<string,unknown>>} */
  async (path, body, key) => {
    const deadline = Date.now() + 60000;
    for (let attempt = 1; ; attempt++) {
      try {
        const r = await fetch(origin + '/api/v1' + path, {
          ...requestInit(body, key),
          redirect: 'error',
          signal: AbortSignal.timeout(15000),
        });
        return await apiResult(r, path);
      } catch (error) {
        if (!retryable(error, body, deadline)) throw error;
        await new Promise((done) => setTimeout(done, Math.min(1000 * attempt, 5000)));
      }
    }
  };
/**
 * An initialized instance's owner access saved here, reused only while its key still identifies
 * the owner; otherwise the owner signs in as before.
 * @param {ReturnType<typeof ownerApi>} api
 * @param {string} file
 * @param {string} origin
 */
async function savedOwner(api, file, origin) {
  let saved;
  try {
    saved = JSON.parse(await readFile(file, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  if (saved?.url !== origin || !saved.access_key)
    return { initialized: true, reused: false, requires_existing_login: true };
  const me = await api('/me', undefined, saved.access_key);
  if (!object(me.principal) || me.principal.kind !== 'owner')
    throw new Error('Saved key does not identify the owner.');
  return { initialized: true, reused: true, file };
}
/**
 * @param {{directory:string,file:string,pending:string}} destination
 * @param {string|null} proof
 */
async function prepareRecovery({ directory, file, pending }, proof) {
  // Setup returns the owner's key once, so make sure there is a place to save it first.
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = await lstat(file).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (target && !target.isFile())
    throw new Error('Owner access destination must be a regular file.');
  const recovery = proof ?? randomBytes(32).toString('hex');
  if (!proof) {
    const handle = await open(pending, 'wx', 0o600);
    try {
      await handle.writeFile(recovery);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
  return recovery;
}
// Do not consume the local proof on a truncated or incomplete success response.
/** @param {Record<string,unknown>} result @param {string} origin */
function ownerAccess({ principal, access_key }, origin) {
  if (
    !object(principal) ||
    typeof principal.id !== 'string' ||
    !principal.id ||
    typeof access_key !== 'string' ||
    !access_key.trim()
  )
    throw new Error(
      'Incomplete owner setup response. Retry from the same directory to recover access.',
    );
  return {
    url: origin,
    principal_id: principal.id,
    access_key,
    sign_in_url: origin + '/#access_key=' + encodeURIComponent(access_key),
  };
}
// An agent-assisted deploy can finish owner creation and hand back a private sign-in link.
/** @param {{url:string,name?:string,setupSecret?:string,directory:string}} options */
export async function initializeOwner({ url, name = 'Owner', setupSecret, directory }) {
  const origin = ownerOrigin(url);
  const api = ownerApi(origin);
  const file = join(directory, 'owner-access.json');
  const pending = join(
    directory,
    '.owner-proof-' + createHash('sha256').update(origin).digest('hex'),
  );
  const initialized = (await api('/status')).initialized;
  const proof = await readFile(pending, 'utf8').catch((error) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
  if (initialized && !proof) return savedOwner(api, file, origin);
  if (typeof setupSecret !== 'string' || setupSecret.length < 24)
    throw new Error('A valid deployment setup secret is required.');
  const recovery = await prepareRecovery({ directory, file, pending }, proof);
  const temporary = file + '.' + randomUUID() + '.tmp';
  const output = await open(temporary, 'wx', 0o600);
  let created = false;
  try {
    const result = await api('/setup', {
      name,
      setup_secret: setupSecret,
      recovery_proof: recovery,
    });
    const access = ownerAccess(result, origin);
    created = true;
    await output.writeFile(JSON.stringify(access, null, 2) + '\n');
    await output.sync();
  } finally {
    await output.close();
    if (!created) await rm(temporary, { force: true });
  }
  try {
    await rename(temporary, file);
  } catch (error) {
    throw new Error(
      `Owner created. Recover the private access file from ${temporary} and move it to ${file}.`,
      { cause: error },
    );
  }
  await rm(pending, { force: true });
  return { initialized: true, reused: false, file };
}
