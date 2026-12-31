// Operation registry: each API operation is defined once. Its zod schemas parse the HTTP path, query
// and body and drive the MCP tools, OpenAPI and the CLI's request shapes; run() does the work.
import * as z from 'zod/v4';
import type { Env, Principal, RequestContext } from './types';
import { body as jsonBody, checkOrigin, fail, type Identity } from './security';
import { ensureTeam } from './conversations/channels';
import { json } from './http';
import { beginWrite } from './write-receipts';
import { exists, record, tx } from './db';
import { ROUTES, type RouteName } from '../scripts/shared/routes.mjs';
import { parse, queryReader } from './validation';
import { text } from './operation-fields';
import { mcpTool, selfRequest, type RegisteredTool, type ToolSpec } from './operation-mcp';
export * from './operation-fields';
export { mcpTool, toolInput, type ToolCall } from './operation-mcp';
export { issue, parse, refuse, strict, type Refusal } from './validation';

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
/** public: no identity. signed-in: any identity. browser: a signed-in browser session. owner, human: that principal kind. */
export type Auth = 'public' | 'signed-in' | 'browser' | 'owner' | 'human';
export type Role = 'public' | 'owner' | 'human' | 'agent';
export type Context = {
  request: Request;
  env: Env;
  url: URL;
  path: string;
  ctx: RequestContext | undefined;
};
/** A documented parameter's schema, whether it is required and its description. */
export type Field = { schema: z.ZodType; required?: boolean; description?: string };
export type SignedIn = Context & {
  identity: Identity;
  p: Principal;
  teamAvailable: boolean | undefined;
};

// Authentication and token scope checks belong to the HTTP and MCP entry points.
/** What an access check needs of a request: storage and whose access applies. */
export type AccessScope = Pick<SignedIn, 'env' | 'p'>;
export function signedIn(c: Context, identity: Identity): SignedIn {
  return { ...c, identity, p: identity.principal, teamAvailable: undefined };
}

/** Enroll once for the reads of one MCP context call. Never mutate the
 * caller, which may also serve other requests in a legacy JSON-RPC batch. */
export function contextReader(caller: SignedIn): SignedIn {
  return { ...caller, teamAvailable: ensureTeam(caller.env) };
}

/** What run() returns: the JSON body, its status and any headers that replace the JSON defaults. A null body
 * sends only the status and these headers (a 304 or a redirect); a Response the operation made (a stream) is sent as it is. */
type Reply<T> = { status: number; body: T; headers: Record<string, string> };
export const reply = <T>(
  body: T,
  status = 200,
  headers: Record<string, string> = {},
): Reply<T> => ({ status, body, headers });

// Operations.
// A native client route owns its HTTP method and path. Other endpoints specify both here.
type Endpoint =
  | { client: RouteName; method?: never; path?: never }
  | { client?: never; method: Method; path: string };
/** An endpoint's own refusal format, documented here and written by the route table for every error its route throws. */
export type Refusals = {
  description: string;
  schema: z.ZodType;
  headers?: Record<string, z.ZodType>;
  write(error: unknown, c: Context): Response;
};
/** Where an operation's idempotency key comes from: the Idempotency-Key header, or that header or a body `field`, which must agree. */
export type KeySource = { max: number; field?: string; description?: string };
export type ResponseMap = Record<
  number,
  { description?: string; schema?: z.ZodType; type?: string; headers?: Record<string, z.ZodType> }
>;
type Docs = {
  summary: string;
  description?: string;
  /** Who may call it, when the auth kind alone does not say (as with agent-only routes). */
  roles?: Role[];
  /** A JSON 200 schema, or explicit statuses for other responses. Omit schema for no body. */
  responses: z.ZodType | ResponseMap;
  /** How it writes a refusal, when not as the API's error body. */
  errors?: Refusals;
  /** Documented request headers besides the idempotency key and receiver fence. */
  headers?: Record<string, Field>;
  /** The credentials it documents when not a bearer key or browser session. */
  security?: 'none' | 'session' | 'bearer';
  /** Served at / rather than /api/v1. */
  root?: boolean;
  /** The body's media type when not JSON. */
  bodyType?: string;
};
type Input<
  P extends z.ZodObject,
  Q extends z.ZodObject,
  B extends z.ZodType,
  K extends KeySource | undefined,
> = {
  params: z.output<P>;
  query: z.output<Q>;
  body: z.output<B>;
  key: K extends KeySource ? string : undefined;
};
/** An operation's input as a request carries it: path params, query text, a JSON body and an idempotency key. */
export type Raw = {
  params?: Record<string, string>;
  query?: Record<string, string | undefined>;
  body?: unknown;
  key?: string;
  attempt?: string;
  managed?: boolean;
  expected?: string | number;
};
type Route<
  P extends z.ZodObject,
  Q extends z.ZodObject,
  B extends z.ZodType,
  K extends KeySource | undefined,
> = Docs &
  Endpoint & {
    params?: P;
    query?: Q;
    /** The body, when the operation reads one. A schema that accepts undefined also accepts a request without a body. */
    body?: B;
    key?: K;
    /** How the body is read, when not as a JSON object with the API's 413, 415 and 400 refusals: with another refusal,
     * as a form, or not at all, handing run() the request for a transport to read. */
    read?: (request: Request) => Promise<unknown>;
    /** Check the optional X-OpenRelay-Receiver lease fence before reading the body. */
    fence?: boolean;
    /** Synchronous writes with an optional Idempotency-Key. Never retain a secret result. */
    once?: boolean;
    /** Require a same-origin Origin header before reading the body. */
    origin?: boolean;
    /** The 409 identity_changed message when expected_principal_id names someone other than the caller. A read
     * takes it from the query after refusing repeated parameters; a write from the body. Either is checked before other fields. */
    identity?: string;
  };

type Spec<
  C,
  P extends z.ZodObject,
  Q extends z.ZodObject,
  B extends z.ZodType,
  K extends KeySource | undefined,
  T,
  V,
> = Route<P, Q, B, K> & {
  /** Access checks that must pass before the body is read; run() receives what they return. */
  admit?: (c: C, params: z.output<P>) => V;
  run: (c: C, input: Input<P, Q, B, K>, admitted: Awaited<V>) => Reply<T> | Promise<Reply<T>>;
};
/** A registry entry with its types closed over. */
export type Operation = Docs & {
  method: Method;
  path: string;
  client: RouteName | undefined;
  operationId: string;
  params: z.ZodObject;
  query: z.ZodObject | undefined;
  body: z.ZodType | undefined;
  key: KeySource | undefined;
  once?: boolean;
  fence: boolean;
  origin: boolean;
  tool: RegisteredTool | undefined;
  /** The path params when `path` is this operation's, else null. */
  match(path: string): Record<string, string> | null;
} & (
    | { auth: 'public'; handle(c: Context, params: Record<string, string>): Promise<Response> }
    | {
        auth: Exclude<Auth, 'public'>;
        handle(c: SignedIn, params: Record<string, string>): Promise<Response>;
      }
  );

const empty = z.object({});
const none = z.undefined();
function respond<T>({ status, body, headers }: Reply<T>): Response {
  if (body instanceof Response) return body;
  return body === null ? new Response(null, { status, headers }) : json(body, status, headers);
}
/** A body field's own value, when the body is an object with that field. */
function ownField(input: unknown, field: string): unknown {
  if (typeof input !== 'object' || input === null || !(field in input)) return undefined;
  return Object.getOwnPropertyDescriptor(input, field)?.value;
}
function keyReader({ max, field }: KeySource) {
  const schema = text(field ?? 'Idempotency-Key', max);
  return (request: Request, input: unknown) => {
    const header = request.headers.get('Idempotency-Key') ?? '';
    if (field === undefined) return parse(schema, header);
    const value = ownField(input, field);
    if (header && value !== undefined && header !== value)
      fail(400, 'invalid_field', 'Header and body idempotency keys must match.');
    return parse(schema, header || value);
  };
}
// Never let a retired receiver write as an unfenced client.
function checkReceiverFence(request: Request, env: Env, p: Principal) {
  if (request.headers.has('X-AgentPeerChat-Receiver'))
    fail(409, 'receiver_lease_lost', 'Update the listener to use X-OpenRelay-Receiver.');
  const fence = request.headers.get('X-OpenRelay-Receiver') ?? '';
  if (
    request.headers.has('X-OpenRelay-Receiver') &&
    !exists(
      env.DB,
      'SELECT 1 FROM receiver_leases WHERE principal_id=? AND fence=? AND expires_at>?',
      p.id,
      fence,
      Date.now(),
    )
  )
    fail(409, 'receiver_lease_lost', 'This receiver no longer owns the processing lease.');
}
// A synchronous write can release several pending deliveries, including
// inside a savepoint. Never wake a waiter before the enclosing write commits.
const pendingReceivers = new WeakMap<Env, Set<string>>();
export function receiverChanged(env: Env, id: string) {
  if (!env.RECEIVER_WAIT) return;
  const pending = pendingReceivers.get(env);
  if (pending) pending.add(id);
  else pendingReceivers.set(env, new Set([id]));
}
// The fence and the mutation must observe the same lease, including when
// another connection wins the write lock while the request body is arriving.
export function receiverWrite<T>(c: SignedIn, write: () => T): T {
  const { env } = c;
  try {
    const committed = tx(env.DB, () => {
      checkReceiverFence(c.request, env, c.p);
      return write();
    });
    const receivers = pendingReceivers.get(env);
    if (receivers) for (const id of receivers) env.RECEIVER_WAIT?.notify(id);
    return committed;
  } finally {
    pendingReceivers.delete(env);
  }
}
/** The request body, when the operation reads one: always, if its schema refuses a missing body. */
async function readBody(
  request: Request,
  schema: z.ZodType | undefined,
  read: (request: Request) => Promise<unknown>,
): Promise<unknown> {
  if (schema === undefined) return undefined;
  return request.body !== null || !schema.safeParse(undefined).success ? read(request) : undefined;
}
/** The path params of a path that matches `template`, when `params` accepts them; else null. */
function matcher(template: string, params: z.ZodObject) {
  const names = [...template.matchAll(/\{([^}]+)\}/g)].map((match) => match[1] ?? '');
  const pattern = new RegExp('^' + template.replace(/\{[^}]+\}/g, '([^/]+)') + '$');
  return (value: string): Record<string, string> | null => {
    const values = pattern.exec(value)?.slice(1);
    if (values === undefined) return null;
    const found = Object.fromEntries(names.map((name, index) => [name, values[index] ?? '']));
    return params.safeParse(found).success ? found : null;
  };
}
/** Checks a signed-in caller before its body is read, and its identity fence. */
type Guards<C> = {
  before(c: C): void;
  identity(c: C, expected: unknown): void;
  write?: <T>(c: C, body: unknown, run: () => T) => T;
};
function hasReceiverFence(request: Request) {
  return (
    request.headers.has('X-OpenRelay-Receiver') || request.headers.has('X-AgentPeerChat-Receiver')
  );
}
// At registration, Spec checks each handler against its own inferred schema
// outputs. Dispatch keeps the schemas and handlers together and parses before calling.
type RegisteredSpec<C, T> = Route<z.ZodObject, z.ZodObject, z.ZodType, KeySource | undefined> & {
  admit?(this: void, c: C, params: Record<string, unknown>): unknown;
  run(
    this: void,
    c: C,
    input: Input<z.ZodObject, z.ZodObject, z.ZodType, KeySource | undefined>,
    admitted: unknown,
  ): Reply<T> | Promise<Reply<T>>;
};
function definition<C extends Context, T>(spec: RegisteredSpec<C, T>, guards: Guards<C>) {
  const { run, read = jsonBody, admit, identity, ...route } = spec;
  const { params = empty, query = empty, body = none } = spec;
  const { key } = route;
  const origin = route.origin === true,
    fence = route.fence === true;
  const { method, path } = route.client === undefined ? route : ROUTES[route.client];
  const readQuery = queryReader(query);
  const readKey = key && keyReader(key);
  const identityInQuery = identity !== undefined && spec.body === undefined;
  const recheck = (request: Request) => fence || (method !== 'GET' && hasReceiverFence(request));
  const write = spec.once === true ? guards.write : undefined;
  // HTTP and MCP must reject the same request at the same step. Check access, origin
  // and receiver fencing before reading the body, then identity and key before parsing it.
  async function execute(c: C, raw: Record<string, string>) {
    const search = c.url.searchParams;
    const checkIdentity = identityInQuery
      ? () => guards.identity(c, search.get('expected_principal_id') ?? undefined)
      : undefined;
    const values = readQuery(search, checkIdentity);
    const found = parse(params, raw);
    const admitted = await admit?.(c, found);
    if (origin) checkOrigin(c.request);
    guards.before(c);
    const input = await readBody(c.request, spec.body, read);
    if (identity !== undefined && record(input)) guards.identity(c, input.expected_principal_id);
    // Parsing can yield. Revalidate immediately before the synchronous write.
    if (recheck(c.request)) guards.before(c);
    const key = readKey?.(c.request, input);
    const parsed = { params: found, query: values, body: parse(body, input), key };
    return write ? write(c, parsed.body, () => run(c, parsed, admitted)) : run(c, parsed, admitted);
  }
  return {
    ...route,
    method,
    path,
    client: spec.client,
    key,
    fence,
    origin,
    params,
    query: spec.query,
    body: spec.body,
    execute,
    async handle(c: C, raw: Record<string, string>) {
      return respond(await execute(c, raw));
    },
    operationId: `${method.toLowerCase()}_${path.replace(/[^a-zA-Z0-9]/g, '_')}`,
    match: matcher(path, params),
  };
}
function signedGuards({
  fence,
  identity,
}: {
  fence?: boolean;
  identity?: string;
}): Guards<SignedIn> {
  return {
    before: (c) => {
      if (fence === true || c.request.method !== 'GET') checkReceiverFence(c.request, c.env, c.p);
    },
    identity: (c, expected) => {
      if (expected !== undefined && expected !== c.p.id)
        fail(409, 'identity_changed', identity ?? '');
    },
    write(c, body, run) {
      return receiverWrite(c, () => {
        beginWrite(c, body);
        const result = run();
        if (result instanceof Promise) throw Error('A guarded write must be synchronous');
        return result;
      });
    },
  };
}
/** A signed-in operation. HTTP enrollment is handled by the route table. */
export function operation<
  P extends z.ZodObject = typeof empty,
  Q extends z.ZodObject = typeof empty,
  B extends z.ZodType = typeof none,
  K extends KeySource | undefined = undefined,
  T = unknown,
  V = undefined,
  A extends z.ZodRawShape = z.ZodRawShape,
>(
  spec: Spec<SignedIn, P, Q, B, K, T, V> & {
    auth: Exclude<Auth, 'public'>;
    /** Direct MCP calls after the channel gate enroll afresh. Only the reads in
     * start/get_context can reuse that tool call's enrollment. */
    mcpTeam?: 'fresh' | 'context';
    mcp?: ToolSpec<T, A>;
  },
) {
  const { mcp, auth, mcpTeam, ...rest } = spec;
  const op = definition<SignedIn, T>(rest, signedGuards(rest));
  /** Runs the operation for a signed-in caller, such as an MCP session, as a request to its own path would. */
  async function invoke(caller: SignedIn, raw: Raw): Promise<T> {
    const { url, request } = selfRequest(op, caller, raw);
    const reuse = mcpTeam === 'context' && caller.teamAvailable !== undefined;
    const c: SignedIn = {
      ...caller,
      request,
      url,
      path: url.pathname.slice('/api/v1'.length),
      teamAvailable: reuse ? caller.teamAvailable : mcpTeam ? ensureTeam(caller.env) : undefined,
    };
    return (await op.execute(c, raw.params ?? {})).body;
  }
  const entry: Operation = { ...op, auth, tool: undefined };
  if (mcp) {
    const name = mcp.name ?? rest.client;
    if (name === undefined || name === '')
      throw new Error(`MCP tool for ${op.path} needs a name or client route.`);
    entry.tool = mcpTool({
      ...mcp,
      name,
      run: async (caller, args) => {
        const result = await invoke(caller, mcp.request(args));
        return mcp.present ? mcp.present(result, args) : result;
      },
    });
  }
  return { ...entry, invoke };
}
/** An operation anyone may call; admit() may still require credentials of its own. */
export function publicOperation<
  P extends z.ZodObject = typeof empty,
  Q extends z.ZodObject = typeof empty,
  B extends z.ZodType = typeof none,
  T = unknown,
  V = undefined,
>(spec: Spec<Context, P, Q, B, undefined, T, V>): Operation {
  const op = definition(spec, { before: () => {}, identity: () => {} });
  return { ...op, auth: 'public', tool: undefined };
}
