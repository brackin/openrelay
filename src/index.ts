// Dispatch the root and API routes with one lazy authentication per request.
import type { Env, RequestContext } from './types';
import {
  errorBody,
  authenticate,
  checkExpectedPrincipal,
  fail,
  human,
  owner,
  refusalFor,
  requireBrowserSession,
} from './security';
import { cliVersion, cliVersionHeader } from './client-release';
import { handleMcp, mcpEndpoint } from './mcp/mcp';
import { oauthGate, oauthOperations, oauthPaths, oauthRefusals } from './mcp/mcp-oauth';
import { rejectMcpOAuthApiAccess } from './mcp/mcp-oauth-tokens';
import { signedIn, type Auth, type Context, type Operation, type SignedIn } from './operations';
import { routes, type Route, type Table } from './registry';
import { json } from './http';

/** OAuth, its consent endpoints and MCP, matched on the whole URL path before /api/v1. */
export const rootRoutes: Table = [
  { method: '*', path: oauthPaths, auth: 'public', errors: oauthRefusals, run: oauthGate },
  ...oauthOperations,
  {
    method: '*',
    path: oauthPaths,
    auth: 'public',
    errors: oauthRefusals,
    run: () => fail(405, 'invalid_request', 'Method not allowed.'),
  },
  mcpEndpoint,
  {
    method: '*',
    path: '/mcp',
    auth: 'public',
    run: ({ request, env, ctx }) => handleMcp(request, env, ctx),
  },
];
/** Where an operation is served: at the origin root, or under /api/v1. */
const served = (op: Operation) => (op.root === true ? '' : '/api/v1') + op.path;
/** The route's params (a pattern's capture is its id), or null when the route does not match. In the root
 * table, `path` is the whole URL path and operations (which have no params there) match where they are served. */
function matches(
  route: Route | Operation,
  { request, path }: Context,
  root: boolean,
): Record<string, string> | null {
  if (route.method !== '*' && route.method !== request.method) return null;
  if ('match' in route) return root ? (served(route) === path ? {} : null) : route.match(path);
  if (typeof route.path === 'string') return route.path === path ? {} : null;
  const match = route.path.exec(path);
  return match ? { id: match[1] ?? '' } : null;
}
function signIn(c: Context): SignedIn {
  const identity = authenticate(c.request, c.env);
  // OAuth consent delegates only the bounded MCP tools, never the broader API.
  rejectMcpOAuthApiAccess(c.env, identity.tokenId);
  return signedIn(c, identity);
}
function authorize(auth: Exclude<Auth, 'public'>, { request, identity, p }: SignedIn) {
  if (auth === 'browser') requireBrowserSession(request, identity);
  if (auth === 'owner') owner(p);
  if (auth === 'human') human(p);
}
/** A request as the route table sees it, and its caller, authenticated at most once. */
type Caller = { c: Context; signedIn: () => SignedIn };
async function answer(route: Route | Operation, params: Record<string, string>, caller: Caller) {
  const id = params.id ?? '';
  if (route.auth === 'public')
    return 'match' in route ? route.handle(caller.c, params) : route.run(caller.c, id);
  const signed = caller.signedIn();
  authorize(route.auth, signed);
  // Gates may match before the actual endpoint has authorized the caller.
  if (!('match' in route)) return route.run(signed, id);
  checkExpectedPrincipal(signed.request, signed.p);
  return route.handle(signed, params);
}
/** The first answer from the table's matching routes, or null when none answers. */
async function dispatch(table: Table, c: Context, root = false) {
  let signed: SignedIn | undefined;
  const caller = { c, signedIn: () => (signed ??= signIn(c)) };
  for (const route of table) {
    // Authenticate once, when the table reaches its first signed-in route.
    if (route.auth !== 'public') caller.signedIn();
    const params = matches(route, c, root);
    if (!params) continue;
    const response = await answer(route, params, caller).catch((error: unknown) => {
      if (!route.errors) throw error;
      return route.errors.write(error, c);
    });
    if (response) return response;
  }
  return null;
}

/** The response to an error no route wrote: its refusal, a storage limit, or a 503 for anything else. */
function failure(error: unknown, requestId: string): Response {
  const refused = refusalFor(error, requestId);
  if (refused) return json(errorBody(refused, requestId), refused.status);
  return json(
    {
      error: {
        code: 'temporarily_unavailable',
        message:
          'Storage is unavailable. Retry with backoff; check database availability, migrations and hosting quotas.',
        request_id: requestId,
      },
    },
    503,
    { 'Retry-After': '60' },
  );
}
const apiPath = (path: string) => path === '/api/v1' || path.startsWith('/api/v1/');

/** The OAuth and MCP root endpoints, the API under /api/v1, or the app's static assets. */
async function serve(c: Context, requestId: string): Promise<Response> {
  const { request, env, url } = c;
  const root = await dispatch(rootRoutes, c, true);
  if (root) return root;
  if (apiPath(url.pathname)) {
    const path = url.pathname.slice('/api/v1'.length).replace(/\/$/, '') || '/';
    // Only a signed-in caller reaches the end of the table; any other path is unknown.
    return (
      (await dispatch(routes, { ...c, path })) ?? fail(404, 'not_found', 'API endpoint not found.')
    );
  }
  if (url.pathname.startsWith('/api/'))
    return json(
      { error: { code: 'not_found', message: 'Use /api/v1.', request_id: requestId } },
      404,
    );
  return env.ASSETS.fetch(request);
}
const securityHeaders = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https://i.giphy.com https://media.giphy.com https://media0.giphy.com https://media1.giphy.com https://media2.giphy.com https://media3.giphy.com https://media4.giphy.com https://c.tenor.com https://media.tenor.com https://media1.tenor.com https://tenor.com/view/; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
const serviceWorkerHeaders = { 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' };

export default {
  async fetch(request: Request, env: Env, ctx?: RequestContext): Promise<Response> {
    const requestId = crypto.randomUUID(),
      url = new URL(request.url);
    const response = await serve({ request, env, url, ctx, path: url.pathname }, requestId).catch(
      (error: unknown) => failure(error, requestId),
    );
    const headers = new Headers(response.headers);
    const added = {
      'X-Request-Id': requestId,
      // Every API response names the CLI release, so an outdated client notices without asking.
      ...(apiPath(url.pathname) ? { [cliVersionHeader]: cliVersion } : {}),
      ...securityHeaders,
      ...(url.pathname === '/sw.js' ? serviceWorkerHeaders : {}),
    };
    for (const [name, value] of Object.entries(added)) headers.set(name, value);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  },
};
