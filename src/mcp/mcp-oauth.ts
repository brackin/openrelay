// MCP OAuth endpoints: discovery, client registration, authorization, tokens, revocation and owner
// consent, with their gate and documentation. OAuth parameters are checked in run(), in RFC 6749's
// order between lookups, and every refusal takes its form. The flows are in mcp-oauth-consent.ts
// and mcp-oauth-tokens.ts.
import * as z from 'zod/v4';
import { newAgentAvatarField } from '../agents/avatar';
import { ApiError, checkOrigin, readBody, secureOrLocal } from '../security';
import { json } from '../http';
import {
  documented,
  publicOperation,
  receiptHeader,
  reply,
  type Context,
  type Operation,
  type Refusals,
} from '../operations';
import { date, id as principalId, OAuthError } from '../api-schemas';
import { SCOPE, bad, publicHeaders } from './mcp-oauth-params';
import {
  approve,
  authorize,
  consentOwner,
  grantTypes,
  register,
  requestDetails,
} from './mcp-oauth-consent';
import { revoke, token } from './mcp-oauth-tokens';

/** The OAuth endpoints: public ones at the origin root, and the owner's consent endpoints under /api/v1. */
export const oauthPaths =
  /^\/(?:\.well-known\/oauth-(?:protected-resource(?:\/mcp)?|authorization-server)|oauth\/(?:register|authorize|token|revoke)|api\/v1\/mcp\/oauth\/(?:request|approve))$/;
const isPublic = (url: URL) => !url.pathname.startsWith('/api/');
/** Every OAuth refusal in RFC 6749 form; the public endpoints' carry CORS and no-store headers. */
const refusals = (description: string): Refusals => ({
  description,
  schema: OAuthError,
  write(error, { url }) {
    if (!(error instanceof ApiError)) throw error;
    return json(
      { error: error.code, error_description: error.message },
      error.status,
      isPublic(url) ? publicHeaders : {},
    );
  },
});
export const oauthRefusals = refusals('OAuth error');
/** Before any OAuth method: HTTPS, no credentials in the URL, and the public endpoints' CORS preflight. */
export function oauthGate({ request, url }: Context) {
  if (!secureOrLocal(url)) bad('invalid_request', 'HTTPS is required.');
  if (
    url.searchParams.has('access_token') ||
    url.searchParams.has('refresh_token') ||
    url.searchParams.has('client_secret')
  )
    bad('invalid_request', 'Credentials must not appear in URLs.');
  if (request.method === 'OPTIONS' && isPublic(url))
    return new Response(null, {
      status: 204,
      headers: {
        ...publicHeaders,
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers':
          url.pathname === '/oauth/register' ? 'Content-Type, Idempotency-Key' : 'Content-Type',
        'Access-Control-Max-Age': '600',
      },
    });
  return null;
}
/** Token and revocation requests: a form, with no Authorization header. */
async function form(request: Request) {
  const type = (request.headers.get('Content-Type') ?? '').toLowerCase();
  if (!type.startsWith('application/x-www-form-urlencoded'))
    bad('invalid_request', 'Use a form-encoded request.');
  return new URLSearchParams(
    await readBody(request, {
      bytes: 16384,
      tooLarge: () => bad('invalid_request', 'Request is too large.', 413),
      missing: () => bad('invalid_request', 'A form body is required.'),
    }),
  );
}
const publicClient =
  (message: string) =>
  ({ request }: Context) => {
    if (request.headers.has('Authorization')) bad('invalid_client', message, 401);
  };

// Documentation of the fields run() checks, and of the responses.
const uri = z.string().meta({ format: 'uri' });
const string = (max: number, min = 1) => ({ type: 'string', maxLength: max, minLength: min });
const uriDocs = { type: 'string', format: 'uri' };
const scopeDocs = { const: SCOPE };
const oauth = { root: true, security: 'none', errors: oauthRefusals } as const;
const consent = {
  roles: ['owner' as const],
  security: 'session' as const,
  errors: refusals('OAuth or owner-session error'),
};
const clientMetadata = {
  client_name: string(100),
  redirect_uris: { type: 'array', items: uriDocs, minItems: 1, maxItems: 10 },
  token_endpoint_auth_method: { const: 'none' },
  grant_types: { type: 'array', items: { enum: grantTypes }, minItems: 1 },
  response_types: { type: 'array', items: { const: 'code' }, minItems: 1, maxItems: 1 },
};
const documentedObject = (fields: Record<string, Record<string, unknown>>) =>
  z.object(
    Object.fromEntries(Object.entries(fields).map(([name, docs]) => [name, documented(docs)])),
  );
const ProtectedResource = z.object({
  resource: uri,
  authorization_servers: z.array(uri),
  scopes_supported: z.array(z.literal(SCOPE)),
  bearer_methods_supported: z.array(z.literal('header')),
  resource_name: z.string().min(1),
});
const protectedResource = (path: string) =>
  publicOperation({
    method: 'GET',
    path,
    ...oauth,
    summary: 'Discover the MCP protected resource',
    responses: ProtectedResource,
    run: ({ url }) =>
      reply(
        {
          resource: url.origin + '/mcp',
          authorization_servers: [url.origin],
          scopes_supported: [SCOPE],
          bearer_methods_supported: ['header'],
          resource_name: 'Relay',
        },
        200,
        publicHeaders,
      ),
  });
const authorizationServer = publicOperation({
  method: 'GET',
  path: '/.well-known/oauth-authorization-server',
  ...oauth,
  summary: 'Discover MCP OAuth endpoints and PKCE support',
  responses: z.object({
    issuer: uri,
    authorization_endpoint: uri,
    token_endpoint: uri,
    registration_endpoint: uri,
    revocation_endpoint: uri,
    response_types_supported: z.array(z.literal('code')),
    grant_types_supported: z.array(z.enum(grantTypes)),
    token_endpoint_auth_methods_supported: z.array(z.literal('none')),
    revocation_endpoint_auth_methods_supported: z.array(z.literal('none')),
    code_challenge_methods_supported: z.array(z.literal('S256')),
    scopes_supported: z.array(z.literal(SCOPE)),
    authorization_response_iss_parameter_supported: z.literal(true),
  }),
  run: ({ url }) =>
    reply(
      {
        issuer: url.origin,
        authorization_endpoint: url.origin + '/oauth/authorize',
        token_endpoint: url.origin + '/oauth/token',
        registration_endpoint: url.origin + '/oauth/register',
        revocation_endpoint: url.origin + '/oauth/revoke',
        response_types_supported: ['code'],
        grant_types_supported: grantTypes,
        token_endpoint_auth_methods_supported: ['none'],
        revocation_endpoint_auth_methods_supported: ['none'],
        code_challenge_methods_supported: ['S256'],
        scopes_supported: [SCOPE],
        authorization_response_iss_parameter_supported: true,
      },
      200,
      publicHeaders,
    ),
});
const registerClient = publicOperation({
  method: 'POST',
  path: '/oauth/register',
  ...oauth,
  headers: receiptHeader,
  body: documentedObject(clientMetadata).meta({ required: ['redirect_uris'] }),
  summary: 'Register a public MCP OAuth client',
  description:
    'No client secret. HTTPS callbacks, or HTTP local loopback callbacks, with no fragment or user info. Registration is rate/capacity limited and does not grant access. Reuse an optional unique Idempotency-Key to recover the same client ID while the registration exists.',
  responses: {
    201: {
      schema: z.object({
        client_id: z.string().min(1).max(100),
        client_id_issued_at: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
        client_name: z.string().min(1).max(100),
        redirect_uris: z.array(uri).min(1).max(10),
        token_endpoint_auth_method: z.literal('none'),
        grant_types: z.array(z.enum(grantTypes)).min(1),
        response_types: z.array(z.literal('code')).min(1).max(1),
        scope: z.literal(SCOPE),
      }),
    },
  },
  run: ({ env, request }, { body }) => register(env, body, request.headers.get('Idempotency-Key')),
});
const authorization = publicOperation({
  method: 'GET',
  path: '/oauth/authorize',
  ...oauth,
  query: documentedObject({
    client_id: string(100),
    redirect_uri: uriDocs,
    response_type: { const: 'code' },
    code_challenge: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' },
    code_challenge_method: { const: 'S256' },
    resource: uriDocs,
    scope: scopeDocs,
    state: string(2048),
  }).meta({
    required: [
      'client_id',
      'redirect_uri',
      'response_type',
      'code_challenge',
      'code_challenge_method',
    ],
  }),
  summary: 'Start owner approval for an MCP app connection',
  description:
    'Requires an exactly registered callback and S256 PKCE. resource, if supplied, must be this origin’s /mcp. Redirects to the owner approval page; requests expire after ten minutes.',
  responses: { 302: { description: 'Open the owner approval page', headers: { Location: uri } } },
  run: ({ env, url }) => authorize(env, url),
});
const exchange = publicOperation({
  method: 'POST',
  path: '/oauth/token',
  ...oauth,
  read: form,
  bodyType: 'application/x-www-form-urlencoded',
  body: z.instanceof(URLSearchParams).meta({
    type: 'object',
    properties: {
      grant_type: { enum: grantTypes },
      client_id: string(100),
      code: { ...string(100), writeOnly: true },
      redirect_uri: uriDocs,
      code_verifier: { ...string(128, 43), writeOnly: true },
      refresh_token: { ...string(100), writeOnly: true },
      resource: uriDocs,
      scope: scopeDocs,
    },
    required: ['grant_type', 'client_id'],
    oneOf: [
      {
        properties: { grant_type: { const: 'authorization_code' } },
        required: ['code', 'redirect_uri', 'code_verifier'],
      },
      { properties: { grant_type: { const: 'refresh_token' } }, required: ['refresh_token'] },
    ],
  }),
  summary: 'Exchange a code or rotate a refresh token',
  description:
    'No Authorization header or client_secret. Access tokens last at most one hour and authorize /mcp only, not direct /api/v1 calls. Grants expire after 30 days. Refresh tokens rotate; reuse revokes the grant. Authorization codes expire after two minutes and are single use.',
  responses: z.object({
    access_token: z.string().min(1),
    token_type: z.literal('Bearer'),
    expires_in: z.int().min(1).max(Number.MAX_SAFE_INTEGER),
    refresh_token: z.string().min(1),
    scope: z.literal(SCOPE),
  }),
  admit: publicClient('This server uses public clients without client secrets.'),
  run: ({ env, url }, { body }) => token(env, url, body),
});
const revocation = publicOperation({
  method: 'POST',
  path: '/oauth/revoke',
  ...oauth,
  read: form,
  bodyType: 'application/x-www-form-urlencoded',
  body: z.instanceof(URLSearchParams).meta({
    type: 'object',
    properties: { client_id: string(100), token: { ...string(100), writeOnly: true } },
    required: ['client_id', 'token'],
  }),
  summary: 'Revoke an MCP connection grant',
  description:
    'No Authorization header. Accepts a refresh or access token for this client. A well-formed unknown token still succeeds; no token-existence disclosure.',
  responses: { 200: { description: 'Revocation handled; empty body' } },
  admit: publicClient('Use the public client ID.'),
  run: ({ env }, { body }) => revoke(env, body),
});
const consentDetails = publicOperation({
  method: 'GET',
  path: '/mcp/oauth/request',
  ...consent,
  // request is a legacy alias for request_id.
  query: documentedObject({ request_id: string(100) }).meta({ required: ['request_id'] }),
  summary: 'Read a pending app approval request',
  description:
    'Owner browser session only; Bearer access is refused. Eligible agents include active identities and unused invitations, not previously disabled agents. request is a legacy alias for request_id.',
  responses: z.object({
    request_id: z.string().min(1).max(100),
    client: z.object({
      name: z.string().min(1).max(100),
      redirect_uri: uri,
      redirect_host: z.string().min(1),
    }),
    resource: uri,
    scope: z.literal(SCOPE),
    expires_at: date,
    agents: z.array(
      z.object({
        id: principalId,
        name: principalId,
        description: z.string().min(0).max(500),
        active: z.literal([0, 1]),
      }),
    ),
  }),
  admit: consentOwner,
  run: ({ env, url }) => requestDetails(env, url),
});
const consentApproval = publicOperation({
  method: 'POST',
  path: '/mcp/oauth/approve',
  ...consent,
  headers: { Origin: { schema: uri, required: true } },
  body: documentedObject({
    request_id: string(100),
    agent_id: string(80),
    name: string(80),
    avatar: newAgentAvatarField,
    instructions: { type: 'string', maxLength: 1200 },
    voice: { type: 'string', maxLength: 400 },
  }).meta({
    required: ['request_id'],
    oneOf: [
      { required: ['agent_id'], not: { required: ['name'] } },
      { required: ['name'], not: { required: ['agent_id'] } },
    ],
  }),
  summary: 'Approve one MCP identity and return the callback',
  description:
    'Owner browser session and exact same-origin Origin required. Choose an existing eligible agent or one new name. Only new identities use avatar. Approval is single-use. The returned callback contains a short-lived code and original state; never log it.',
  responses: z.object({ redirect_url: uri }),
  admit(c) {
    checkOrigin(c.request);
    consentOwner(c);
  },
  run: ({ env, url }, { body }) => approve(env, url, body),
});
export const oauthOperations: Operation[] = [
  protectedResource('/.well-known/oauth-protected-resource'),
  protectedResource('/.well-known/oauth-protected-resource/mcp'),
  authorizationServer,
  registerClient,
  authorization,
  exchange,
  revocation,
  consentDetails,
  consentApproval,
];
