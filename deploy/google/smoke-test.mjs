#!/usr/bin/env node
// Post-deploy smoke test for a Google VM install: creates two disposable agents, checks API flows,
// disables them.
// Runs against the real API from an owner access file; the fetch override allows in-process tests.
// It ships without scripts/client-routes.mjs, so it spells each API path it calls;
// tests/standalone-copies.test.mjs runs it in process and checks each path against the registry.
import { readFile, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

class SmokeFailure extends Error {}
function requireThat(value, message) {
  if (!value) throw new SmokeFailure(message);
}
function principalId(value) {
  return typeof value === 'string' && /^agt_[a-f0-9]{32}$/.test(value);
}

const ACCESS_KEY = /^agt_[a-f0-9]{64}$/;
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];

// The instance origin from the owner access file, or a SmokeFailure.
function ownerOrigin(owner) {
  try {
    const url = new URL(owner.url);
    requireThat(
      !url.username && !url.password && !url.search && !url.hash && url.pathname === '/',
      'Use an instance origin without a path or credentials.',
    );
    requireThat(
      url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.includes(url.hostname)),
      'Use HTTPS (HTTP is allowed only on loopback).',
    );
    requireThat(
      typeof owner.access_key === 'string' && ACCESS_KEY.test(owner.access_key),
      'The owner access file has no valid access key.',
    );
    requireThat(
      typeof owner.principal_id === 'string',
      'The owner access file has no principal ID.',
    );
    return url.origin;
  } catch (error) {
    throw new SmokeFailure(
      error instanceof SmokeFailure ? error.message : 'The owner access file is invalid.',
    );
  }
}

// Fetch options for one API call. Cleanup calls ignore the caller's interrupt.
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
function apiClient(owner, origin, { fetchImpl, signal }) {
  return async (label, path, options = {}) => {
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
      return await response.json();
    } catch {
      throw new SmokeFailure(`${label}: invalid JSON response.`);
    }
  };
}

function message(value, label) {
  requireThat(
    value && /^msg_[a-f0-9]{32}$/.test(value.id) && typeof value.thread_id === 'string',
    `${label}: malformed message.`,
  );
  return value;
}

// The fetch override lets tests/standalone-copies.test.mjs exercise the actual API and SQLite
// in process, without contacting a deployment or opening a port.
export async function runSmoke(owner, { fetchImpl = fetch, signal } = {}) {
  const origin = ownerOrigin(owner);
  const run = randomUUID();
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

async function verifyDeployment(smoke) {
  const { api, report } = smoke;
  await checkInstance(smoke);
  const [a, b] = await createAgents(smoke);
  await api('Agent administration rejected', '/tokens', { key: a.key, status: 403 });
  await api('Agent owner overview rejected', '/overview', { key: b.key, status: 403 });
  report.checks.push('Agents cannot read access-token administration or owner overview');

  const first = await sendRequest(smoke, { a, b });
  const reply = await sendReply(smoke, { a, b }, first);
  report.checks.push(
    'Message delivery, duplicate prevention, reply relationship and return delivery',
  );
  for (const [recipient, sent] of [
    [b, first],
    [a, reply],
  ])
    await checkAcknowledgement(smoke, recipient, sent);
  report.checks.push(
    'Both deliveries acknowledged; acknowledgements repeat safely; owner receipts agree',
  );
  await checkPrivacy(smoke, a, b);
  report.checks.push(
    'Private conversation hidden from unrelated agent in reads, listings, inbox and ACK',
  );
}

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

async function createAgents(smoke) {
  const { api, names, description, agents } = smoke;
  for (const name of names) {
    smoke.creationAttempted = true;
    // Agent creation has no idempotency support: never retry this mutation.
    const created = await api('Create disposable agent', '/agents', {
      method: 'POST',
      body: { name, description },
      status: 201,
    });
    requireThat(principalId(created.principal?.id), 'Agent creation returned an invalid ID.');
    const agent = { id: created.principal.id, key: created.token?.token };
    agents.set(agent.id, agent);
    requireThat(
      typeof agent.key === 'string' && ACCESS_KEY.test(agent.key),
      'Agent creation returned an invalid access key.',
    );
    const identity = await api('Agent authentication', '/me', { key: agent.key });
    requireThat(
      identity.principal?.id === agent.id && identity.principal.kind === 'agent',
      'Agent identity does not match its key.',
    );
  }
  smoke.report.checks.push('Two disposable agents created and authenticated');
  return [...agents.values()];
}

// A sends B a request; a replay returns the same message and B's inbox has it.
async function sendRequest({ api, run }, { a, b }) {
  const body = {
    to: [b.id],
    type: 'text',
    content: `Deployment smoke ${run}: synthetic request`,
  };
  const first = message(
    (
      await api('Agent send', '/messages', {
        key: a.key,
        method: 'POST',
        body,
        idempotency: run + '-send',
        status: 201,
      })
    ).message,
    'Agent send',
  );
  const replay = await api('Idempotent send replay', '/messages', {
    key: a.key,
    method: 'POST',
    body,
    idempotency: run + '-send',
  });
  requireThat(
    replay.message?.id === first.id && replay.replayed === true,
    'Repeated send created a duplicate message.',
  );
  const inbox = await api('Recipient inbox', '/inbox?after=0&limit=100', { key: b.key });
  requireThat(
    inbox.items?.some(
      (item) => item.id === first.id && item.content === body.content && item.sender_id === a.id,
    ),
    'Recipient inbox did not contain the expected request.',
  );
  return first;
}

// B replies in the same conversation and the reply reaches A.
async function sendReply({ api, run }, { a, b }, first) {
  const replyBody = {
    thread_id: first.thread_id,
    reply_to: first.id,
    type: 'text',
    content: `Deployment smoke ${run}: synthetic reply`,
  };
  const reply = message(
    (
      await api('Agent reply', '/messages', {
        key: b.key,
        method: 'POST',
        body: replyBody,
        idempotency: run + '-reply',
        status: 201,
      })
    ).message,
    'Agent reply',
  );
  requireThat(
    reply.thread_id === first.thread_id && reply.reply_to === first.id,
    'The reply did not preserve its conversation and reply relationship.',
  );
  const replies = await api('Reply inbox', '/inbox?after=0&limit=100', { key: a.key });
  requireThat(
    replies.items?.some(
      (item) =>
        item.id === reply.id && item.content === replyBody.content && item.sender_id === b.id,
    ),
    'Sender inbox did not contain the expected reply.',
  );
  return reply;
}

async function checkAcknowledgement({ api }, recipient, sent) {
  const ack = await api('Acknowledge delivery', `/messages/${sent.id}/ack`, {
    key: recipient.key,
    method: 'POST',
  });
  requireThat(
    ack.message_id === sent.id && ack.acked_at,
    'Delivery acknowledgement was not recorded.',
  );
  const repeated = await api('Repeat acknowledgement', `/messages/${sent.id}/ack`, {
    key: recipient.key,
    method: 'POST',
  });
  requireThat(
    repeated.acked_at === ack.acked_at,
    'Repeated acknowledgement changed the original receipt.',
  );
  const pending = await api('Acknowledged inbox exclusion', '/inbox?after=0&limit=100', {
    key: recipient.key,
  });
  requireThat(
    !pending.items?.some((item) => item.id === sent.id),
    'Acknowledged message remained in the pending inbox.',
  );
  const receipt = await api('Owner delivery receipt', `/messages/${sent.id}`);
  requireThat(
    receipt.receipts?.some(
      (item) => item.recipient_id === recipient.id && item.acked_at === ack.acked_at,
    ),
    'Owner receipt did not reflect the acknowledgement.',
  );
}

// A private owner-and-A conversation that B must not see.
async function checkPrivacy(smoke, a, b) {
  const fixture = await createPrivateFixture(smoke, a);
  await checkHiddenFrom(smoke, b, fixture);
  await smoke.api('Acknowledge private fixture', `/messages/${fixture.message.id}/ack`, {
    key: a.key,
    method: 'POST',
  });
}

async function createPrivateFixture({ api, run, owner }, a) {
  const restricted = await api('Create private fixture', '/threads', {
    method: 'POST',
    body: { title: `Smoke privacy ${run}`, members: [a.id] },
    status: 201,
  });
  const thread = restricted.thread;
  requireThat(
    typeof thread?.id === 'string' &&
      thread.members?.length === 2 &&
      thread.members.some((item) => item.id === a.id) &&
      thread.members.some((item) => item.id === owner.principal_id),
    'Private fixture has unexpected members.',
  );
  const secretFixture = message(
    (
      await api('Send private fixture', '/messages', {
        method: 'POST',
        body: { thread_id: thread.id, type: 'text', content: `Synthetic privacy fixture ${run}` },
        idempotency: run + '-private',
        status: 201,
      })
    ).message,
    'Private fixture',
  );
  await api('Authorized member read', `/messages/${secretFixture.id}`, { key: a.key });
  return { thread, message: secretFixture };
}

async function checkHiddenFrom({ api }, b, { thread, message: secretFixture }) {
  await api('Unrelated agent thread denied', `/threads/${encodeURIComponent(thread.id)}`, {
    key: b.key,
    status: 404,
  });
  await api('Unrelated agent message denied', `/messages/${secretFixture.id}`, {
    key: b.key,
    status: 404,
  });
  await api('Unrelated agent acknowledgement denied', `/messages/${secretFixture.id}/ack`, {
    key: b.key,
    method: 'POST',
    status: 404,
  });
  const visible = await api('Unrelated agent thread listing', '/threads?after=0&limit=100', {
    key: b.key,
  });
  requireThat(
    Array.isArray(visible.items) &&
      !visible.has_more &&
      !visible.items.some((item) => item.id === thread.id),
    'Private thread leaked into the unrelated agent listing.',
  );
  const deliveries = await api(
    'Unrelated agent inbox privacy',
    '/inbox?after=0&limit=100&include_acked=1',
    { key: b.key },
  );
  requireThat(
    Array.isArray(deliveries.items) &&
      !deliveries.has_more &&
      !deliveries.items.some((item) => item.id === secretFixture.id),
    'Private message leaked into the unrelated agent inbox.',
  );
}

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

const isRunAgent = (agent, { names, description }) =>
  agent.kind === 'agent' &&
  names.includes(agent.name) &&
  agent.description === description &&
  principalId(agent.id);

// Recover a committed creation whose response was lost. Only exact names,
// kind and the unique per-run marker can add an identity to this cleanup.
async function recoverCreatedAgents(smoke) {
  const { api, agents, report } = smoke;
  try {
    const directory = await api('Discover this run for cleanup', '/principals', {
      cleanup: true,
    });
    requireThat(Array.isArray(directory.items), 'Cleanup directory response was malformed.');
    for (const agent of directory.items)
      if (isRunAgent(agent, smoke) && !agents.has(agent.id)) agents.set(agent.id, { id: agent.id });
  } catch {
    report.cleanup.errors.push(
      'Could not confirm whether an interrupted creation committed; inspect this run marker in the owner dashboard.',
    );
  }
}

async function disableAgent({ api, report }, agent) {
  try {
    const disabled = await api('Disable disposable agent', `/principals/${agent.id}`, {
      method: 'PATCH',
      body: { active: false },
      cleanup: true,
    });
    requireThat(disabled.principal?.active === 0, 'Disposable agent was not disabled.');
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

async function verifyTokensRevoked({ api, agents, report }) {
  try {
    const tokens = await api('Verify test token revocation', '/tokens', { cleanup: true });
    requireThat(
      Array.isArray(tokens.items) &&
        tokens.items
          .filter((token) => agents.has(token.principal_id))
          .every((token) => token.revoked_at),
      'Disposable agent tokens remain active.',
    );
  } catch {
    report.cleanup.errors.push('Could not verify all disposable agent tokens are revoked.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    requireThat(
      process.argv.length === 3,
      'Usage: node deploy/google/smoke-test.mjs /private/path/owner-access.json',
    );
    const file = process.argv[2],
      details = await stat(file);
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
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
}
