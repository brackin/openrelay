#!/usr/bin/env node
// @ts-check
// Post-deploy smoke test for a Google VM install: creates two disposable agents, checks API flows,
// disables them.
// Runs against the real API from an owner access file; the fetch override allows in-process tests.
// It ships without scripts/shared/routes.mjs, so it spells each API path it calls;
// tests/core/release/standalone-copies.test.mjs runs it in process and checks each path against the registry.
import { readFile, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

/**
 * @typedef {{url:string,access_key:string,principal_id:string}} Owner
 * @typedef {{id:string,key:string}} Agent
 * @typedef {{id:string,thread_id:string,reply_to?:string}} Message
 * @typedef {{id:string,members:{id:string}[]}} Thread
 * @typedef {{id:string,kind?:string,name?:string,description?:string,active?:number}} Principal
 * @typedef {Principal & {content?:string,sender_id?:string,principal_id?:string,revoked_at?:string|null}} Item
 * @typedef {{name?:string,initialized?:boolean,principal?:Principal,token?:{token?:string},
 *   message?:Message,replayed?:boolean,thread?:Thread,items?:Item[],has_more?:boolean,next_cursor?:string,
 *   message_id?:string,acked_at?:string,receipts?:{recipient_id:string,acked_at:string}[]}} Reply
 * @typedef {{key?:string|null,method?:string,body?:object,idempotency?:string,cleanup?:boolean,status?:number}} Options
 * @typedef {{fetchImpl?: typeof fetch, signal?:AbortSignal}} Transport
 * @typedef {{ok:boolean,run_id:string,checks:string[],error?:string,retained_artifacts?:string,
 *   cleanup:{ok:boolean,disabled_agent_ids:string[],errors:string[]}}} Report
 * @typedef {{owner:Owner, run:string, names:string[], description:string, agents:Map<string,{id:string,key?:string}>,
 *   report:Report, creationAttempted:boolean, api:ReturnType<typeof apiClient>}} Smoke
 */

class SmokeFailure extends Error {}
/** @param {unknown} value @param {string} message @returns {asserts value} */
function requireThat(value, message) {
  if (!value) throw new SmokeFailure(message);
}
/** @param {unknown} value */
const principalId = (value) => typeof value === 'string' && /^agt_[a-f0-9]{32}$/.test(value);
/** @param {unknown} key @returns {key is string} */
const accessKey = (key) => typeof key === 'string' && /^agt_[a-f0-9]{64}$/.test(key);
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];

// The instance origin from the owner access file, or a SmokeFailure.
/** @param {Owner} owner */
function ownerOrigin(owner) {
  const url = typeof owner?.url === 'string' && URL.parse(owner.url);
  requireThat(url, 'The owner access file is invalid.');
  requireThat(
    !url.username && !url.password && !url.search && !url.hash && url.pathname === '/',
    'Use an instance origin without a path or credentials.',
  );
  requireThat(
    url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.includes(url.hostname)),
    'Use HTTPS (HTTP is allowed only on loopback).',
  );
  requireThat(accessKey(owner.access_key), 'The owner access file has no valid access key.');
  requireThat(typeof owner.principal_id === 'string', 'The owner access file has no principal ID.');
  return url.origin;
}

// Fetch options for one API call. Cleanup calls ignore the caller's interrupt.
/** @param {Owner} owner @param {Options} options @param {AbortSignal|undefined} signal @returns {RequestInit} */
function requestInit(
  owner,
  { key = owner.access_key, method = 'GET', body, idempotency, cleanup = false },
  signal,
) {
  const timeout = AbortSignal.timeout(15000);
  return {
    method,
    redirect: 'error',
    signal: !cleanup && signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: {
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(idempotency ? { 'Idempotency-Key': idempotency } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

// An API caller that requires the expected status and a JSON body.
/** @param {Owner} owner @param {string} origin @param {{fetchImpl:typeof fetch,signal?:AbortSignal}} transport */
function apiClient(owner, origin, { fetchImpl, signal }) {
  /** @param {string} label @param {string} path @param {Options} [options] @returns {Promise<Reply>} */
  return async function api(label, path, options = {}) {
    let response;
    try {
      response = await fetchImpl(origin + '/api/v1' + path, requestInit(owner, options, signal));
    } catch {
      throw new SmokeFailure(`${label}: request failed or timed out.`);
    }
    const { status = 200 } = options;
    requireThat(
      response.status === status,
      `${label}: expected HTTP ${status}, received HTTP ${response.status}.`,
    );
    try {
      const data = await response.json();
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
      return data;
    } catch {
      throw new SmokeFailure(`${label}: invalid JSON response.`);
    }
  };
}

/** @param {Message|undefined} value @param {string} label */
function message(value, label) {
  requireThat(
    value && /^msg_[a-f0-9]{32}$/.test(value.id) && typeof value.thread_id === 'string',
    `${label}: malformed message.`,
  );
  return value;
}

// The fetch override lets tests/core/release/standalone-copies.test.mjs exercise the actual API and SQLite
// in process, without contacting a deployment or opening a port.
/** @param {Owner} owner @param {Transport} [options] */
export async function runSmoke(owner, { fetchImpl = fetch, signal } = {}) {
  const origin = ownerOrigin(owner),
    run = randomUUID();
  /** @type {Smoke} */
  const smoke = {
    owner,
    run,
    description: `Disposable deployment verification ${run}`,
    names: ['A', 'B'].map((letter) => `OpenRelay smoke ${run} ${letter}`),
    agents: new Map(),
    report: {
      ok: false,
      run_id: run,
      checks: [],
      cleanup: { ok: true, disabled_agent_ids: [], errors: [] },
    },
    creationAttempted: false,
    api: apiClient(owner, origin, { fetchImpl, signal }),
  };
  try {
    await verifyDeployment(smoke);
    smoke.report.ok = true;
  } catch (error) {
    smoke.report.error =
      error instanceof SmokeFailure
        ? error.message
        : 'Unexpected verification failure; exception details suppressed to protect credentials.';
  } finally {
    await cleanUp(smoke);
  }
  return smoke.report;
}

/** @param {Smoke} smoke */
async function verifyDeployment(smoke) {
  const {
    api,
    report: { checks },
  } = smoke;
  await checkInstance(smoke);
  const [a, b] = await createAgents(smoke);
  await api('Agent administration rejected', '/tokens', { key: a.key, status: 403 });
  await api('Agent history export rejected', '/export', { key: b.key, status: 403 });
  checks.push('Agents cannot read access-token administration or export message history');

  const first = await checkDelivery(smoke, { sender: a, recipient: b });
  const reply = await checkDelivery(smoke, { sender: b, recipient: a }, first);
  checks.push('Message delivery, duplicate prevention, reply relationship and return delivery');
  await checkAcknowledgement(smoke, b, first);
  await checkAcknowledgement(smoke, a, reply);
  checks.push('Both deliveries acknowledged; acknowledgements repeat safely; owner receipts agree');
  await checkPrivacy(smoke, a, b);
  checks.push('Private conversation hidden from unrelated agent in reads, listings, inbox and ACK');
}

/** @param {Smoke} smoke */
async function checkInstance({ api, owner, report }) {
  const status = await api('Instance status', '/status', { key: null });
  requireThat(
    status.name === 'openrelay' && status.initialized === true,
    'Initialize the owner separately before running this script.',
  );
  const me = await api('Owner authentication', '/me');
  requireThat(
    me.principal?.kind === 'owner' && me.principal.id === owner.principal_id,
    'The access file must identify this instance owner.',
  );
  await api('Anonymous access rejected', '/me', { key: null, status: 401 });
  report.checks.push('Initialized instance; owner authenticated; anonymous access rejected');
}

/** @param {Smoke} smoke */
async function createAgents(smoke) {
  const { api, names, description, agents } = smoke;
  /** @type {Agent[]} */
  const active = [];
  for (const name of names) {
    smoke.creationAttempted = true;
    // A lost creation response can be recovered by its unique run marker during cleanup.
    const created = await api('Create disposable agent', '/agents', {
      method: 'POST',
      body: { name, description },
      status: 201,
    });
    requireThat(
      created.principal && created.principal.name === name && isRunAgent(created.principal, smoke),
      'Agent creation returned an unexpected identity.',
    );
    const agent = { id: created.principal.id, key: created.token?.token };
    requireThat(accessKey(agent.key), 'Agent creation returned an invalid access key.');
    const identity = await api('Agent authentication', '/me', { key: agent.key });
    requireThat(
      identity.principal?.id === agent.id && identity.principal.kind === 'agent',
      'Agent identity does not match its key.',
    );
    // Only the authenticated identity or an independent directory lookup can authorize cleanup.
    agents.set(agent.id, agent);
    active.push({ id: agent.id, key: agent.key });
  }
  smoke.report.checks.push('Two disposable agents created and authenticated');
  return active;
}

// Exercise both directions with the same inbox check. Only the initial send is replayed.
/** @param {Smoke} smoke @param {{sender:Agent,recipient:Agent}} pair @param {Message} [parent] */
async function checkDelivery({ api, run }, { sender, recipient }, parent) {
  const [kind, label, key] = parent
    ? ['reply', 'Agent reply', '-reply']
    : ['request', 'Agent send', '-send'];
  const body = {
    ...(parent ? { thread_id: parent.thread_id, reply_to: parent.id } : { to: [recipient.id] }),
    type: 'text',
    content: `Deployment smoke ${run}: synthetic ${kind}`,
  };
  const options = { key: sender.key, method: 'POST', body, idempotency: run + key };
  const sent = message((await api(label, '/messages', { ...options, status: 201 })).message, label);
  if (parent) {
    requireThat(
      sent.thread_id === parent.thread_id && sent.reply_to === parent.id,
      'The reply did not preserve its conversation and reply relationship.',
    );
  } else {
    const replay = await api('Idempotent send replay', '/messages', options);
    requireThat(
      replay.message?.id === sent.id && replay.replayed === true,
      'Repeated send created a duplicate message.',
    );
  }

  const inbox = await api(parent ? 'Reply inbox' : 'Recipient inbox', '/inbox?after=0&limit=100', {
    key: recipient.key,
  });
  requireThat(
    inbox.items?.some(
      (item) =>
        item.id === sent.id && item.content === body.content && item.sender_id === sender.id,
    ),
    parent
      ? 'Sender inbox did not contain the expected reply.'
      : 'Recipient inbox did not contain the expected request.',
  );
  return sent;
}

// A missing or incomplete page cannot prove that a record is absent.
/** @param {Reply} page @param {string} id @param {string} failure */
function checkAbsent(page, id, failure) {
  requireThat(
    Array.isArray(page.items) && !page.has_more && !page.items.some((item) => item.id === id),
    failure,
  );
}

/** @param {Smoke} smoke @param {Agent} recipient @param {Message} sent */
async function checkAcknowledgement({ api }, recipient, sent) {
  const path = `/messages/${sent.id}`;
  /** @param {string} label */
  const ackCall = (label) => api(label, path + '/ack', { key: recipient.key, method: 'POST' });
  const ack = await ackCall('Acknowledge delivery');
  requireThat(
    ack.message_id === sent.id && ack.acked_at,
    'Delivery acknowledgement was not recorded.',
  );
  const repeated = await ackCall('Repeat acknowledgement');
  requireThat(
    repeated.acked_at === ack.acked_at,
    'Repeated acknowledgement changed the original receipt.',
  );
  const pending = await api('Acknowledged inbox exclusion', '/inbox?after=0&limit=100', {
    key: recipient.key,
  });
  checkAbsent(pending, sent.id, 'Could not confirm removal from the pending inbox.');
  const receipt = await api('Owner delivery receipt', path);
  requireThat(
    receipt.receipts?.some((r) => r.recipient_id === recipient.id && r.acked_at === ack.acked_at),
    'Owner receipt did not reflect the acknowledgement.',
  );
}

// A private owner-and-A conversation that B must not see.
/** @param {Smoke} smoke @param {Agent} a @param {Agent} b */
async function checkPrivacy(smoke, a, b) {
  const fixture = await createPrivateFixture(smoke, a);
  await checkHiddenFrom(smoke, b, fixture);
  await smoke.api('Acknowledge private fixture', `/messages/${fixture.message.id}/ack`, {
    key: a.key,
    method: 'POST',
  });
}

/** @param {Smoke} smoke @param {Agent} a */
async function createPrivateFixture({ api, run, owner }, a) {
  const { thread } = await api('Create private fixture', '/threads', {
    method: 'POST',
    body: { title: `Smoke privacy ${run}`, members: [a.id] },
    status: 201,
  });
  requireThat(
    typeof thread?.id === 'string' &&
      thread.members?.length === 2 &&
      [a.id, owner.principal_id].every((id) => thread.members.some((m) => m.id === id)),
    'Private fixture has unexpected members.',
  );
  const sent = await api('Send private fixture', '/messages', {
    method: 'POST',
    body: { thread_id: thread.id, type: 'text', content: `Synthetic privacy fixture ${run}` },
    idempotency: run + '-private',
    status: 201,
  });
  const secretFixture = message(sent.message, 'Private fixture');
  await api('Authorized member read', `/messages/${secretFixture.id}`, { key: a.key });
  return { thread, message: secretFixture };
}

/** @param {Smoke} smoke @param {Agent} b @param {{thread:Thread,message:Message}} fixture */
async function checkHiddenFrom({ api }, b, { thread, message: secretFixture }) {
  /** @param {string} label @param {string} path @param {string} [method] */
  const denied = (label, path, method = 'GET') =>
    api(label, path, { key: b.key, status: 404, method });
  const path = `/messages/${secretFixture.id}`;
  await denied('Unrelated agent thread denied', `/threads/${encodeURIComponent(thread.id)}`);
  await denied('Unrelated agent message denied', path);
  await denied('Unrelated agent acknowledgement denied', path + '/ack', 'POST');
  const credentials = { key: b.key };
  const threads = await api('Unrelated agent threads', '/threads?after=0&limit=100', credentials);
  checkAbsent(
    threads,
    thread.id,
    'Could not verify thread exclusion from the unrelated agent listing.',
  );
  const inbox = await api(
    'Unrelated agent inbox',
    '/inbox?after=0&limit=100&include_acked=1',
    credentials,
  );
  checkAbsent(
    inbox,
    secretFixture.id,
    'Could not verify message exclusion from the unrelated inbox.',
  );
}

/** @param {Smoke} smoke */
async function cleanUp(smoke) {
  const { report } = smoke;
  if (smoke.creationAttempted) {
    await recoverCreatedAgents(smoke);
    for (const agent of smoke.agents.values()) await disableAgent(smoke, agent);
    await verifyTokensRevoked(smoke);
  }
  report.cleanup.ok = report.cleanup.errors.length === 0;
  report.ok &&= report.cleanup.ok;
  report.retained_artifacts =
    'Upstream has no hard-delete API: disabled test identities, synthetic conversations and receipts remain as history.';
}

/** @param {Principal} agent @param {Smoke} smoke */
const isRunAgent = (agent, { names, description }) =>
  agent.kind === 'agent' &&
  typeof agent.name === 'string' &&
  names.includes(agent.name) &&
  agent.description === description &&
  principalId(agent.id);

// Recover a committed creation whose response was lost. Only exact names,
// kind and the unique per-run marker can add an identity to this cleanup.
/** @param {Smoke} smoke */
async function recoverCreatedAgents(smoke) {
  const { api, agents, report } = smoke;
  try {
    const directory = await api('Discover agents for cleanup', '/principals', { cleanup: true });
    requireThat(Array.isArray(directory.items), 'Cleanup directory response was malformed.');
    for (const agent of directory.items)
      if (isRunAgent(agent, smoke) && !agents.has(agent.id)) agents.set(agent.id, { id: agent.id });
  } catch {
    report.cleanup.errors.push(
      'Could not confirm whether an interrupted creation committed; inspect this run marker in the owner dashboard.',
    );
  }
}

/** @param {Smoke} smoke @param {{id:string,key?:string}} agent */
async function disableAgent({ api, report }, agent) {
  try {
    const disabled = await api('Disable disposable agent', `/principals/${agent.id}`, {
      method: 'PATCH',
      body: { active: false },
      cleanup: true,
    });
    requireThat(
      disabled.principal?.id === agent.id && disabled.principal.active === 0,
      'Disposable agent was not disabled.',
    );
    if (agent.key)
      await api('Revoked agent key rejected', '/me', {
        key: agent.key,
        status: 401,
        cleanup: true,
      });
    report.cleanup.disabled_agent_ids.push(agent.id);
  } catch {
    report.cleanup.errors.push(`Unable to verify disabling and key revocation for ${agent.id}.`);
  }
}

/** @param {Smoke} smoke */
async function verifyTokensRevoked({ api, agents, report }) {
  // Unrelated active keys sort ahead of revoked keys on the workspace-wide list.
  // A new fixture has a single initial key. An empty or partial page proves nothing.
  for (const id of agents.keys()) {
    try {
      const tokens = await api(
        'Verify test token revocation',
        '/tokens?principal_id=' + encodeURIComponent(id),
        { cleanup: true },
      );
      requireThat(
        Array.isArray(tokens.items) &&
          tokens.items.length > 0 &&
          !tokens.next_cursor &&
          tokens.items.every(
            (t) => t.principal_id === id && typeof t.revoked_at === 'string' && t.revoked_at,
          ),
        'Disposable agent key revocation was not confirmed.',
      );
    } catch {
      report.cleanup.errors.push(`Could not verify key revocation for ${id}.`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController(),
    interrupt = () => controller.abort();
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, interrupt);
  try {
    requireThat(
      process.argv.length === 3,
      'Usage: node deploy/google/smoke-test.mjs /private/path/owner-access.json',
    );
    const file = process.argv[2];
    const details = await stat(file);
    requireThat(
      details.isFile() && (details.mode & 0o077) === 0,
      'The owner access file must be private (chmod 600).',
    );
    let owner;
    try {
      owner = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      throw new SmokeFailure('Cannot read the owner access file as JSON.');
    }
    const report = await runSmoke(owner, { signal: controller.signal });
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.ok ? 0 : 1;
  } catch (error) {
    console.error(
      error instanceof SmokeFailure
        ? error.message
        : 'Unable to run smoke verification; check the private owner access file and local runtime.',
    );
    process.exitCode = 1;
  } finally {
    for (const sig of ['SIGINT', 'SIGTERM']) process.removeListener(sig, interrupt);
  }
}
