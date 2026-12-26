// The published OpenAPI document, generated from the operation registry and the response schemas.
import * as z from 'zod/v4';
import { receiptHeader } from './operation-fields';
import { record } from './db';
import type { KeySource, Operation, ResponseMap, Role } from './operations';

type Json = { [key: string]: unknown };
const MAX = Number.MAX_SAFE_INTEGER;

/** A zod schema and the JSON Schema it converts to, as zod's override hook receives them. */
type Conversion = { zodSchema: z.core.$ZodTypes; jsonSchema: z.core.JSONSchema.BaseSchema };
/** Fields marked `.meta({ undocumented: true })` are accepted but not published. */
const undocumented = (field: z.core.$ZodType) => z.globalRegistry.get(field)?.undocumented === true;
function omitUndocumented({ zodSchema, jsonSchema }: Conversion) {
  if (zodSchema._zod.def.type !== 'object') return;
  for (const [name, field] of Object.entries(zodSchema._zod.def.shape)) {
    if (!undocumented(field)) continue;
    delete jsonSchema.properties?.[name];
    if (jsonSchema.required)
      jsonSchema.required = jsonSchema.required.filter((key) => key !== name);
  }
}
/** Integers keep only the bounds their schema states, not zod's implicit safe-integer range. */
function statedIntegerBounds({ zodSchema, jsonSchema }: Conversion) {
  if (zodSchema._zod.def.type !== 'number' || jsonSchema.type !== 'integer') return;
  const checks = (zodSchema._zod.def.checks ?? []).map((check) => check._zod.def.check);
  if (jsonSchema.minimum === -MAX) delete jsonSchema.minimum;
  if (jsonSchema.maximum === MAX && !checks.includes('less_than')) delete jsonSchema.maximum;
}
/** JSON Schema in the document's conventions: integers without zod's implicit safe-integer bounds,
 * documented defaults kept for query fields that convert their text (zod omits defaults of transforms),
 * and no undocumented object fields. */
function override(conversion: Conversion) {
  omitUndocumented(conversion);
  statedIntegerBounds(conversion);
  const fallback = z.globalRegistry.get(conversion.zodSchema)?.default;
  if (fallback !== undefined) conversion.jsonSchema.default = fallback;
}
/** `anyOf: [scalar, {type: 'null'}]` as the scalar with a type list; other values are unchanged. */
function nullableScalar(result: Json): Json {
  const anyOf: unknown[] = Array.isArray(result.anyOf) ? result.anyOf : [];
  const [inner, nothing, ...rest] = anyOf;
  if (
    !record(inner) ||
    !record(nothing) ||
    rest.length > 0 ||
    nothing.type !== 'null' ||
    Object.keys(nothing).length !== 1 ||
    typeof inner.type !== 'string' ||
    ['object', 'array', 'null'].includes(inner.type)
  )
    return result;
  const { anyOf: _anyOf, ...own } = result;
  return { ...inner, type: [inner.type, 'null'], ...own };
}
/** Nullable scalars as a type list, and references to the document's components. */
function tidy(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(tidy);
  if (!record(value)) return value;
  const result: Json = {};
  for (const [key, item] of Object.entries(value))
    if (item !== undefined)
      result[key] =
        key === '$ref' && typeof item === 'string'
          ? item.replace('#/$defs/', '#/components/schemas/')
          : tidy(item);
  return nullableScalar(result);
}
const options = {
  target: 'draft-2020-12',
  unrepresentable: 'any',
  io: 'input',
  uri: (id: string) => `#/components/schemas/${id}`,
  override,
} as const;
/** One schema with references to components; definitions are the components themselves. */
function schema(value: z.ZodType): Json {
  const { $schema: _schema, $defs: _defs, ...rest } = z.toJSONSchema(value, options);
  const result = tidy(rest);
  return record(result) ? result : {};
}
/** A documented parameter's schema, whether it is required and its description. */
type Field = { schema: z.ZodType; required?: boolean; description?: string };
/** A parameter documents its own description beside its schema; query lists are comma-separated. */
function parameter(name: string, where: 'query' | 'header' | 'path', field: Field): Json {
  const { description: own, ...rest } = schema(field.schema);
  const text = field.description ?? own;
  return {
    name,
    in: where,
    ...(field.required === true ? { required: true } : {}),
    ...(where === 'query' && rest.type === 'array' ? { style: 'form', explode: false } : {}),
    schema: rest,
    ...(typeof text === 'string' ? { description: text } : {}),
  };
}
const rolesFor = (op: Operation): Role[] =>
  op.roles ??
  (op.auth === 'public'
    ? ['public']
    : op.auth === 'owner'
      ? ['owner']
      : op.auth === 'signed-in'
        ? ['owner', 'human', 'agent']
        : ['owner', 'human']);
const fence =
  'Optional processing-lease fence returned by POST /receiver/lease. When present, it must match this identity’s unexpired lease; otherwise the request returns 409 receiver_lease_lost. Omit for ordinary clients that do not use receiver leases.';
const sharedKey = (field: string) =>
  `Required in either this header or body ${field} (at least one must be present); when both are supplied they must match. ` +
  'Reuse only for the same method, path, request content and expected revision.';
const securityOf = {
  none: [],
  session: [{ sessionCookie: [] }],
  bearer: [{ bearerAuth: [] }],
  either: [{ bearerAuth: [] }, { sessionCookie: [] }],
};
const errorResponse = {
  description: 'Error; see error codes in the protocol guide.',
  content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
};

/** An object schema's fields, which zod types loosely. */
const fieldsOf = (object: z.ZodObject) =>
  Object.entries(object.shape).filter(
    (entry): entry is [string, z.ZodType] => entry[1] instanceof z.ZodType,
  );
/** The query fields the document publishes, each required as the query schema says. */
function queryParameters(op: Operation): Json[] {
  if (!op.query) return [];
  const query = schema(op.query);
  const required = new Set(Array.isArray(query.required) ? query.required : []);
  return fieldsOf(op.query)
    .filter(([, field]) => !undocumented(field))
    .map(([name, field]) =>
      parameter(name, 'query', { schema: field, required: required.has(name) }),
    );
}
/** The Idempotency-Key header: required, unless a body field may carry the key instead. */
function keyParameter({ max, field, description }: KeySource): Json {
  const header = { name: 'Idempotency-Key', in: 'header' };
  const keySchema = { type: 'string', maxLength: max, minLength: 1 };
  return field === undefined
    ? { ...header, required: true, schema: keySchema }
    : { ...header, schema: keySchema, description: description ?? sharedKey(field) };
}
const originParameter = {
  name: 'Origin',
  in: 'header',
  required: true,
  schema: { type: 'string', minLength: 1 },
};
const fenceParameter = {
  name: 'X-OpenRelay-Receiver',
  in: 'header',
  required: false,
  schema: { type: 'string', maxLength: 100, minLength: 1 },
  description: fence,
};
const principalParameter = {
  name: 'X-OpenRelay-Expected-Principal',
  in: 'header',
  schema: { type: 'string', minLength: 1, maxLength: 80 },
  description: 'Require this signed-in identity. A mismatch returns 409 identity_changed.',
};
function parametersOf(op: Operation): Json[] {
  const signedIn = op.auth !== 'public';
  const headers = { ...(op.once === true ? receiptHeader : {}), ...op.headers };
  return [
    ...queryParameters(op),
    ...(op.key ? [keyParameter(op.key)] : []),
    ...(op.origin ? [originParameter] : []),
    ...(signedIn || op.security === 'bearer' ? [principalParameter] : []),
    ...(op.fence || (signedIn && op.method !== 'GET') ? [fenceParameter] : []),
    ...Object.entries(headers).map(([name, header]) => parameter(name, 'header', header)),
    ...fieldsOf(op.params).map(([name, field]) =>
      parameter(name, 'path', { schema: field, required: true }),
    ),
  ];
}
const headersOf = (headers: Record<string, z.ZodType>) => ({
  headers: Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name, { schema: schema(value) }]),
  ),
});
/** Each success status, then the refusal the operation writes (the API's error body by default). */
function responsesOf(op: Operation): Json {
  const responses: Json = {};
  const success: ResponseMap =
    op.responses instanceof z.ZodType ? { 200: { schema: op.responses } } : op.responses;
  for (const [status, response] of Object.entries(success))
    responses[status] = {
      description: response.description ?? 'Success',
      ...(response.headers ? headersOf(response.headers) : {}),
      ...(response.schema
        ? {
            content: { [response.type ?? 'application/json']: { schema: schema(response.schema) } },
          }
        : {}),
    };
  responses.default = op.errors
    ? {
        description: op.errors.description,
        content: { 'application/json': { schema: schema(op.errors.schema) } },
        ...(op.errors.headers ? headersOf(op.errors.headers) : {}),
      }
    : errorResponse;
  return responses;
}
/** The documented credentials: as stated, or none, a browser session, or either credential by auth kind. */
function securityFor(op: Operation) {
  if (op.security) return securityOf[op.security];
  if (op.auth === 'public') return securityOf.none;
  return op.auth.startsWith('browser') ? securityOf.session : securityOf.either;
}
const requestBody = (body: z.ZodType, type = 'application/json') => ({
  requestBody: {
    required: !body.safeParse(undefined).success,
    content: { [type]: { schema: schema(body) } },
  },
});
function document(op: Operation): Json {
  const parameters = parametersOf(op);
  return {
    summary: op.summary,
    description: op.description ?? '',
    operationId: op.operationId,
    'x-roles': rolesFor(op),
    security: securityFor(op),
    ...(op.root === true ? { servers: [{ url: '/' }] } : {}),
    responses: responsesOf(op),
    ...(op.body ? requestBody(op.body, op.bodyType) : {}),
    ...(parameters.length > 0 ? { parameters } : {}),
  };
}

/** The OpenAPI document for these operations, with every registered component schema. */
export function openApi(operations: Operation[]): Json {
  const paths: Record<string, Json> = {};
  for (const op of operations) (paths[op.path] ??= {})[op.method.toLowerCase()] = document(op);
  const { schemas } = z.toJSONSchema(z.globalRegistry, options);
  const components = Object.fromEntries(
    Object.entries(schemas).map(([name, value]) => {
      const { $schema: _schema, $id: _id, ...rest } = value;
      return [name, tidy(rest)];
    }),
  );
  return {
    openapi: '3.1.0',
    info: {
      title: 'OpenRelay',
      version: '1.0.0',
      description:
        'Private agent coordination with Team and Random channels, topic replies, DMs, shared instructions and MCP. ' +
        'Hosted on Node.js with native SQLite. HTTP paths use /api/v1 unless an operation overrides its server to /. See /protocol.html for reliability semantics.',
    },
    servers: [{ url: '/api/v1' }],
    paths,
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer' },
        sessionCookie: { type: 'apiKey', in: 'cookie', name: 'ag_session' },
      },
      schemas: components,
    },
  };
}
