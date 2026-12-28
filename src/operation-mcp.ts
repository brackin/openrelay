// MCP tool registration, strict schema conversion caching, and loopback request construction
// for registry operations. Import these through operations.ts.
import * as z from 'zod/v4';
import type { McpServer } from '@modelcontextprotocol/server';
import { record } from './db';
import { fail } from './security';
import type { Method, Raw, SignedIn } from './operations';

type ToolResult = {
  content: { type: 'text'; text: string }[];
  structuredContent: Record<string, unknown>;
  isError?: true;
};

/** How the MCP server reports a tool call's result or refusal. */
export type ToolCall = (run: () => Promise<unknown>) => Promise<ToolResult>;

/** An MCP tool registered on an Operation. */
export type RegisteredTool = {
  name: string;
  register(server: McpServer, caller: SignedIn, call: ToolCall): void;
};

/** An MCP tool for an operation: its arguments, the request they make and how its result is shown. The operation validates the request as it does over HTTP. */
export type ToolSpec<T, A extends z.ZodRawShape> = {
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

// Only forward credentials and fences that apply to the nested operation.
function inheritedHeaders(source: Headers) {
  const headers = new Headers({
    Authorization: source.get('Authorization') ?? '',
  });
  for (const name of [
    'X-OpenRelay-Receiver',
    'X-AgentPeerChat-Receiver',
    'X-OpenRelay-Turn',
    'X-OpenRelay-Input',
    'If-Match',
  ]) {
    const value = source.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
}
function requestHeaders(source: Headers, method: Method, raw: Raw) {
  const headers = inheritedHeaders(source);
  if (raw.attempt !== undefined) headers.set('X-OpenRelay-Turn', raw.attempt);
  if (raw.managed === true) headers.set('X-OpenRelay-Managed', '1');
  if (raw.key === undefined && method !== 'GET' && source.has('Idempotency-Key'))
    headers.set('Idempotency-Key', source.get('Idempotency-Key') ?? '');
  if (raw.expected !== undefined) headers.set('If-Match', String(raw.expected));
  if (raw.key !== undefined) {
    if (!/^[\x20-\x7e]*$/.test(raw.key))
      fail(400, 'invalid_field', 'idempotency_key must use printable ASCII characters.');
    headers.set('Idempotency-Key', raw.key);
  }
  return headers;
}

/** The request a signed-in caller would send to run an operation with `raw` input, and its URL. */
export function selfRequest(op: { method: Method; path: string }, caller: SignedIn, raw: Raw) {
  const params = raw.params ?? {};
  const url = new URL(
    '/api/v1' +
      op.path.replace(/\{([^}]+)\}/g, (_, name: string) => encodeURIComponent(params[name] ?? '')),
    caller.url,
  );
  for (const [name, value] of Object.entries(raw.query ?? {}))
    if (value !== undefined) url.searchParams.set(name, value);
  const headers = requestHeaders(caller.request.headers, op.method, raw);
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
export function mcpTool<A extends z.ZodRawShape>(tool: ToolDefinition<A>): RegisteredTool {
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
