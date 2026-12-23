// Operation registry: each API operation is defined once. Its zod schemas parse the HTTP path, query
// and body and drive the MCP tools, OpenAPI and the CLI's request shapes; run() does the work.
import { z } from 'zod/v4';
import type { McpServer } from '@modelcontextprotocol/server';
import type { Env, Principal, RequestContext } from './types';
import { body as jsonBody, checkOrigin, fail, type Identity } from './security';
import { ensureSharedChannels } from './conversations/channels';
import { json } from './http';
import { exists, record } from './db';
import { ROUTES, type RouteName } from '../scripts/client-routes.mjs';
import { parse, queryReader } from './validation';
import { text } from './operation-fields';
export * from './operation-fields';
export { issue, parse, refuse, strict, type Refusal } from './validation';

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
/** public: no identity. signed-in: any identity. browser: a signed-in browser session.
 * browser-stream: the same session for EventSource, without the origin check. owner, human: that principal kind. */
export type Auth = 'public' | 'signed-in' | 'browser' | 'browser-stream' | 'owner' | 'human';
export type Role = 'public' | 'owner' | 'human' | 'agent';
export type Context = {
  request: Request;
  env: Env;
  url: URL;
  path: string;
  ctx: RequestContext | undefined;
};
export type SignedIn = Context & {
  identity: Identity;
  p: Principal;
  channels: Set<string>;
  enrolledForRead?: true;
};

// Authentication and token scope checks belong to the HTTP and MCP entry points.
export function signedIn(c: Context, identity: Identity): SignedIn {
  return { ...c, identity, p: identity.principal, channels: new Set() };
}

/** Enroll once for the parallel reads of one MCP context call. Never mutate the
 * caller, which may also serve other requests in a legacy JSON-RPC batch. */
export function contextReader(caller: SignedIn): SignedIn {
  return { ...caller, channels: ensureSharedChannels(caller.env), enrolledForRead: true };
}

/** What run() returns: the JSON body, its status and any headers that replace the JSON defaults. A null body
 * sends only the status and these headers (a 304 or a redirect); a Response the operation made (a stream) is sent as it is. */
export type Reply<T> = { status: number; body: T; headers: Record<string, string> };
export const reply = <T>(
  body: T,
  status = 200,
  headers: Record<string, string> = {},
): Reply<T> => ({ status, body, headers });

// Operations.
/** The method, path and name of the client route `name` (scripts/client-routes.mjs), for the operation that serves it. */
export const clientRoute = <N extends RouteName>(name: N) => ({ client: name, ...ROUTES[name] });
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
  headers?: Record<string, { schema: z.ZodType; required?: boolean; description?: string }>;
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
};
/** An MCP tool for an operation: its arguments, the request they make and how its result is shown. The operation validates the request as it does over HTTP. */
type ToolSpec<T, A extends z.ZodRawShape> = {
  /** Defaults to the registered client route name. */
  name?: string;
  description: string;
  readOnly: boolean;
  /** Reads are idempotent. Writes must opt in. */
  idempotent?: boolean;
  /** Removes something rather than only adding to it. */
  destructive?: boolean;
  args: A;
  request(args: z.output<z.ZodObject<A>>): Raw;
  present?(result: T, args: z.output<z.ZodObject<A>>): unknown;
};
type Spec<
  C,
  P extends z.ZodObject,
  Q extends z.ZodObject,
  B extends z.ZodType,
  K extends KeySource | undefined,
  T,
  V,
> = Docs & {
  method: Method;
  path: string;
  /** The client route this operation serves, with its method and path; set them with clientRoute(). */
  client?: RouteName;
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
  /** Require a same-origin Origin header before reading the body. */
  origin?: boolean;
  /** The 409 identity_changed message when expected_principal_id names someone other than the caller. A read
   * takes it from the query after refusing repeated parameters; a write from the body. Either is checked before other fields. */
  identity?: string;
  /** Access checks that must pass before the body is read; run() receives what they return. */
  admit?: (c: C, params: z.output<P>) => V;
  run: (c: C, input: Input<P, Q, B, K>, admitted: Awaited<V>) => Reply<T> | Promise<Reply<T>>;
};
type ToolResult = {
  content: { type: 'text'; text: string }[];
  structuredContent: Record<string, unknown>;
  isError?: true;
};
/** How the MCP server reports a tool call's result or refusal. */
export type ToolCall = (run: () => Promise<unknown>) => Promise<ToolResult>;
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
  fence: boolean;
  origin: boolean;
  tool:
    | { name: string; register(server: McpServer, caller: SignedIn, call: ToolCall): void }
    | undefined;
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
/** The optional X-OpenRelay-Receiver header must name this identity's unexpired receiver lease. */
function checkReceiverFence(request: Request, env: Env, p: Principal) {
  const current = request.headers.get('X-OpenRelay-Receiver');
  const previous = request.headers.get('X-AgentPeerChat-Receiver');
  if (current !== null && previous !== null && current !== previous)
    fail(409, 'receiver_lease_lost', 'Conflicting receiver leases.');
  const fence = current ?? previous ?? '';
  if (
    fence !== '' &&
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
type Guards<C> = { before(c: C): void; identity(c: C, expected: unknown): void };
function definition<
  C extends Context,
  P extends z.ZodObject,
  Q extends z.ZodObject,
  B extends z.ZodType,
  K extends KeySource | undefined,
  T,
  V,
>(spec: Spec<C, P, Q, B, K, T, V>, guards: Guards<C>) {
  // TypeScript cannot relate an omitted part to its generic default, so the defaults are typed once here.
  const params = (spec.params ?? empty) as P,
    query = (spec.query ?? empty) as Q,
    body = (spec.body ?? none) as B;
  const { run, read = jsonBody, admit: checkAccess, identity, ...route } = spec;
  const admit = (checkAccess ?? (() => undefined)) as (c: C, params: z.output<P>) => V;
  const { method, path, key, origin = false, fence = false } = route;
  type Key = Input<P, Q, B, K>['key'];
  const readQuery = queryReader(query);
  const readKey = key && keyReader(key);
  // HTTP and MCP must reject the same request at the same step. Check access, origin
  // and receiver fencing before reading the body, then identity and key before parsing it.
  async function execute(c: C, raw: Record<string, string>) {
    const search = c.url.searchParams;
    const checkIdentity =
      identity !== undefined && spec.body === undefined
        ? () => guards.identity(c, search.get('expected_principal_id') ?? undefined)
        : undefined;
    const values = readQuery(search, checkIdentity);
    const found = parse(params, raw);
    const admitted = await admit(c, found);
    if (origin) checkOrigin(c.request);
    guards.before(c);
    const input = await readBody(c.request, spec.body, read);
    if (identity !== undefined && record(input)) guards.identity(c, input.expected_principal_id);
    const idempotency = readKey?.(c.request, input) as Key;
    return run(
      c,
      { params: found, query: values, body: parse(body, input), key: idempotency },
      admitted,
    );
  }
  return {
    ...route,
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
/** The request a signed-in caller would send to run an operation with `raw` input, and its URL. */
function selfRequest(op: { method: Method; path: string }, caller: SignedIn, raw: Raw) {
  const params = raw.params ?? {};
  const url = new URL(
    '/api/v1' +
      op.path.replace(/\{([^}]+)\}/g, (_, name: string) => encodeURIComponent(params[name] ?? '')),
    caller.url,
  );
  for (const [name, value] of Object.entries(raw.query ?? {}))
    if (value !== undefined) url.searchParams.set(name, value);
  const headers = new Headers({
    Authorization: caller.request.headers.get('Authorization') ?? '',
  });
  if (raw.key !== undefined) headers.set('Idempotency-Key', raw.key);
  if (raw.body !== undefined) headers.set('Content-Type', 'application/json');
  const request = new Request(url, {
    method: op.method,
    headers,
    ...(raw.body === undefined ? {} : { body: JSON.stringify(raw.body) }),
  });
  return { url, request };
}
/** A tool's strict input schema, built once per process. MCP builds a server for every request, and
 * tools/list converts each input schema to JSON Schema; that conversion depends only on the schema and
 * the target, so it runs once per target and each call returns a fresh copy. Library options (which may
 * hold callbacks) skip the cache. Validation is the strict object's own. The converted schema leaves out
 * its $schema URL: the SDK asks for draft 2020-12, which MCP assumes for a schema that names none, and
 * repeating the URL in every tool only lengthens tools/list. */
export function toolInput<A extends z.ZodRawShape>(args: A) {
  const standard = z.strictObject(args)['~standard'];
  type Options = Parameters<typeof standard.jsonSchema.input>[0];
  const converted = new Map<string, string>();
  const convert = (io: 'input' | 'output') => (options: Options) => {
    if (options.libraryOptions !== undefined) return standard.jsonSchema[io](options);
    const key = io + ' ' + options.target;
    let json = converted.get(key);
    if (json === undefined) {
      const { $schema: _dialect, ...schema } = standard.jsonSchema[io](options);
      json = JSON.stringify(schema);
      converted.set(key, json);
    }
    // The conversion is always a JSON object, so its copy is one too.
    const copy: unknown = JSON.parse(json);
    return record(copy) ? copy : {};
  };
  return {
    '~standard': {
      ...standard,
      jsonSchema: { input: convert('input'), output: convert('output') },
    },
  };
}
/** An MCP tool: its arguments, annotations, and what a call runs for the session's caller. */
type ToolDefinition<A extends z.ZodRawShape> = Omit<ToolSpec<unknown, A>, 'request' | 'present'> & {
  name: string;
  run(caller: SignedIn, args: z.output<z.ZodObject<A>>): Promise<unknown>;
};
/** An MCP tool for one or more operations: each call runs the definition for the session's caller. */
export function mcpTool<A extends z.ZodRawShape>(
  tool: ToolDefinition<A>,
): NonNullable<Operation['tool']> {
  const inputSchema = toolInput(tool.args);
  return {
    name: tool.name,
    register(server, caller, call) {
      server.registerTool(
        tool.name,
        {
          description: tool.description,
          inputSchema,
          annotations: {
            readOnlyHint: tool.readOnly,
            destructiveHint: tool.destructive === true,
            idempotentHint: tool.idempotent ?? tool.readOnly,
            openWorldHint: false,
          },
        },
        async (args) => call(() => tool.run(caller, args)),
      );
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
    mcpChannels?: 'fresh' | 'context';
    mcp?: ToolSpec<T, A>;
  },
) {
  const { mcp, auth, mcpChannels, ...rest } = spec;
  const op = definition(rest, {
    before: (c) => {
      if (rest.fence === true) checkReceiverFence(c.request, c.env, c.p);
    },
    identity: (c, expected) => {
      if (expected !== undefined && expected !== c.p.id)
        fail(409, 'identity_changed', rest.identity ?? '');
    },
  });
  /** Runs the operation for a signed-in caller, such as an MCP session, as a request to its own path would. */
  async function invoke(caller: SignedIn, raw: Raw): Promise<T> {
    const { url, request } = selfRequest(op, caller, raw);
    const reuse = mcpChannels === 'context' && caller.enrolledForRead === true;
    const c: SignedIn = {
      ...caller,
      request,
      url,
      path: url.pathname.slice('/api/v1'.length),
      channels: reuse
        ? caller.channels
        : mcpChannels
          ? ensureSharedChannels(caller.env)
          : new Set(),
    };
    return (await op.execute(c, raw.params ?? {})).body;
  }
  const entry: Operation = { ...op, auth, tool: undefined };
  if (mcp) {
    const name = mcp.name ?? rest.client;
    if (name === undefined || name === '')
      throw new Error(`MCP tool for ${rest.path} needs a name or client route.`);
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
