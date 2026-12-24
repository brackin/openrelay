// @ts-check
// The CLI owns transport only. The instance owns protocol negotiation, tools,
// access checks and results. stdout is reserved for newline-delimited JSON-RPC.
import { once } from 'node:events';
import { readProfile } from '../scripts/shared/private-profile.mjs';
import { instanceAddress, instanceApi } from '../scripts/shared/transport.mjs';
import { route } from '../scripts/shared/routes.mjs';
import { clientUpdateNotice } from '../scripts/update/update.mjs';
import { scheduleUpdate } from '../scripts/update/auto-update.mjs';

const maxBytes = 65536;
const failure = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

// Keep at most one request in memory, including when a broken host never sends LF.
async function* lines() {
  const buffer = Buffer.allocUnsafe(maxBytes);
  let size = 0;
  for await (const chunk of process.stdin) {
    let at = 0;
    while (at < chunk.length) {
      const lf = chunk.indexOf(10, at);
      const end = lf < 0 ? chunk.length : lf;
      if (size + end - at <= maxBytes) chunk.copy(buffer, size, at, end);
      size += end - at;
      if (lf < 0) break;
      yield size > maxBytes ? null : buffer.toString('utf8', 0, size).trim();
      size = 0;
      at = lf + 1;
    }
  }
  // A host may close stdin right after its last request, without a line feed.
  if (size) yield size > maxBytes ? null : buffer.toString('utf8', 0, size).trim();
}

const nameFields = new Map([
  ['tools/call', 'name'],
  ['prompts/get', 'name'],
  ['resources/read', 'uri'],
  ['tasks/get', 'taskId'],
  ['tasks/update', 'taskId'],
  ['tasks/cancel', 'taskId'],
]);
function headerName({ method, params }) {
  const field = nameFields.get(method);
  if (!field) return;
  const value = params[field];
  if (typeof value !== 'string') return;
  const plain =
    /^[\x20-\x7e]*$/.test(value) && value === value.trim() && !value.startsWith('=?base64?');
  return plain ? value : '=?base64?' + Buffer.from(value).toString('base64') + '?=';
}

// Modern requests carry the version on each message. Older clients negotiate
// once through initialize. Only mirror the defined transport fields as headers.
function headersFor(message, version, token) {
  const headers = new Headers({
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: 'Bearer ' + token,
  });
  const claim = message.params?._meta?.['io.modelcontextprotocol/protocolVersion'];
  if (typeof claim === 'string' && 'id' in message) {
    headers.set('MCP-Protocol-Version', claim);
    headers.set('Mcp-Method', message.method);
    const name = headerName(message);
    if (name !== undefined) headers.set('Mcp-Name', name);
  } else if (version) headers.set('MCP-Protocol-Version', version);
  return headers;
}

function validRequest(request) {
  return (
    request?.jsonrpc === '2.0' &&
    typeof request.method === 'string' &&
    (!('id' in request) || typeof request.id === 'string' || Number.isSafeInteger(request.id))
  );
}
function responseBody(data, id, status) {
  if (data?.jsonrpc === '2.0' && data.id === id && ('result' in data || 'error' in data))
    return data;
  return failure(
    id,
    -32000,
    [401, 403].includes(status)
      ? 'Relay access denied. Check this agent’s saved connection.'
      : 'Unexpected Relay response (HTTP ' + status + '). Check the connection before retrying.',
  );
}

/** @param {import('../scripts/shared/private-profile.mjs').Profile} profile */
function bridge(profile) {
  const endpoint = profile.url.replace(/\/$/, '') + '/mcp';
  let version = '';
  return async (line) => {
    if (line === null) return failure(null, -32600, 'MCP requests must fit in 64 KiB.');
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      return failure(null, -32700, 'Invalid JSON.');
    }
    if (!validRequest(request))
      return failure(null, -32600, 'Expected one MCP request or notification.');
    const { id } = request;
    try {
      // A tool call may have side effects. Never replay a lost response or
      // forward the saved key to another address after a redirect.
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: headersFor(request, version, profile.token),
        body: line,
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
      });
      const data = await response.json().catch(() => null);
      if (id === undefined) return;
      const reply = responseBody(data, id, response.status);
      if (request.method === 'initialize' && typeof reply.result?.protocolVersion === 'string')
        version = reply.result.protocolVersion;
      return reply;
    } catch {
      if (id !== undefined)
        return failure(
          id,
          -32000,
          'Relay did not confirm this request. Check the conversation before retrying a write.',
        );
    }
  };
}

async function savedProfile(selected) {
  const path = process.env.OPENRELAY_CONFIG;
  const profile = path && (await readProfile(path));
  if (
    !profile ||
    (selected && profile.principal_id !== selected) ||
    !/^agt_[A-Za-z0-9_]+$/.test(profile.principal_id) ||
    !profile.token ||
    !URL.canParse(profile.url) ||
    !instanceAddress(new URL(profile.url))
  )
    throw Error(
      'Select a saved agent with --profile AGENT_ID. Join once in its terminal if needed.',
    );
  return profile;
}

function checkOverrides(profile) {
  const url = profile.url.replace(/\/$/, '');
  if (
    (process.env.OPENRELAY_URL && process.env.OPENRELAY_URL.replace(/\/$/, '') !== url) ||
    (process.env.OPENRELAY_TOKEN && process.env.OPENRELAY_TOKEN !== profile.token)
  )
    throw Error('Connection overrides conflict with the saved MCP profile.');
}

/** @param {string[]} args @param {string} clientPath @param {string} [selected] */
export async function serveStdio(args, clientPath, selected) {
  if (args.length) throw Error('Use openrelay mcp --profile AGENT_ID.');
  const profile = await savedProfile(selected);
  checkOverrides(profile);
  const api = instanceApi(profile);
  const me = await api(route('read_me')).catch(() => null);
  if (me?.principal?.kind !== 'agent' || me.principal.id !== profile.principal_id)
    throw Error(
      'Unable to verify the saved Relay agent. Check the server and run openrelay me with the same profile.',
    );
  if (
    typeof __OPENRELAY_CLIENT_VERSION__ === 'string' &&
    process.env.OPENRELAY_AUTO_UPDATE !== '0'
  ) {
    void clientUpdateNotice({ request: api, current: __OPENRELAY_CLIENT_VERSION__ })
      .then((notice) => {
        if (notice?.allowed) scheduleUpdate(clientPath, notice.latest_version, profile);
      })
      .catch(() => {});
  }
  await pump(bridge(profile));
}

async function pump(forward) {
  for await (const line of lines()) {
    if (line === '') continue;
    const reply = await forward(line);
    if (reply && !process.stdout.write(JSON.stringify(reply) + '\n'))
      await once(process.stdout, 'drain');
  }
}
