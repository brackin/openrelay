// Shared fields for HTTP requests and the MCP arguments that produce them.
import * as z from 'zod/v4';
import { refuse, type Refusal } from './validation';

/** Measure text in UTF-16 code units to preserve the API's length limits. */
export const units = (min: number, max: number) =>
  z
    .string()
    .refine((value) => value.length >= min && value.length <= max)
    .meta({ minLength: min, maxLength: max });
/** Validate the untrimmed input. Task retries hash exactly what the caller sent. SQLite ends text at
 * a NUL character, so storage would measure less than this does. */
export const words = (field: string, max: number) =>
  refuse(
    units(1, max).refine((value) => !!value.trim() && !value.includes('\0')),
    {
      code: 'invalid_field',
      message: `${field} must be a nonempty string of at most ${max} characters.`,
    },
  );
export const text = (field: string, max = 120) =>
  words(field, max).transform((value) => value.trim());
/** 1–32 principal IDs, without duplicates and sorted. */
export const principalIds = (field: string) =>
  refuse(
    z
      .array(text(field, 80))
      .min(1)
      .max(32)
      .meta({ uniqueItems: true })
      .transform((values) => [...new Set(values)].sort()),
    { code: 'invalid_field', message: `${field} must contain 1–32 principal IDs.` },
  );
/** A path segment: any nonempty text the route matched. */
export const segment = z.string().min(1);
export const pathId = z.object({ id: segment });
export const provideOnce = (name: string) => ({
  code: 'invalid_field',
  message: `Provide ${name} once.`,
});
const safeInteger = (value: string) => /^\d+$/.test(value) && Number.isSafeInteger(Number(value));
/** A query cursor: a nonnegative safe integer in decimal, kept as text. */
export const cursor = (message: string, once?: Refusal) =>
  refuse(z.string().refine(safeInteger), { code: 'invalid_cursor', message }, once).meta({
    type: 'integer',
    minimum: 0,
    maximum: Number.MAX_SAFE_INTEGER,
  });
/** A page cursor that starts at 0. */
export const after = (message: string, once?: Refusal) =>
  cursor(message, once).default('0').meta({ default: 0 });
// Both surfaces accept the positive SQLite row range and the initial cursor 0.
// Check decimal syntax before BigInt because Zod can run refinements after a failed regex.
const rowDigits = /^\d{1,19}$/;
const rowCursor = z
  .string()
  .regex(rowDigits)
  .refine((value) => !rowDigits.test(value) || BigInt(value) <= 9223372036854775807n);
/** A repeated HTTP cursor is refused. Normalize leading zeros for the query. */
export const wideCursor = (message: string, once?: Refusal) => {
  const refusal = { code: 'invalid_cursor', message };
  return refuse(
    rowCursor.transform((value) => BigInt(value).toString()),
    refusal,
    once ?? refusal,
  );
};
/** A query page size from 1 to `max`, `fallback` when absent; `once` refuses a repeated size the same way, or as it says. */
export const limit = (
  max = 100,
  fallback = 50,
  { name = 'limit', once = false }: { name?: string; once?: boolean | Refusal } = {},
) => {
  const refusal = { code: 'invalid_limit', message: `${name} must be between 1 and ${max}.` };
  return refuse(
    z.codec(
      z.string().refine((value) => /^\d+$/.test(value)),
      z.int().min(1).max(max),
      { decode: Number, encode: String },
    ),
    refusal,
    once === true ? refusal : once === false ? undefined : once,
  )
    .meta({ type: 'integer', minimum: 1, maximum: max })
    .default(fallback)
    .meta({ default: fallback });
};
/** A 0 or 1 query flag, `fallback` when absent; `once` refuses a repeated flag the same way. */
export const flag = (message: string, fallback = false, once = false) => {
  const refusal = { code: 'invalid_field', message };
  return refuse(
    z.codec(z.enum(['0', '1']), z.boolean(), {
      decode: (value) => value === '1',
      encode: (value) => (value ? '1' : '0'),
    }),
    refusal,
    once ? refusal : undefined,
  )
    .meta({ type: 'integer', enum: [0, 1] })
    .default(fallback)
    .meta({ default: Number(fallback) });
};
/** A field run() checks itself, in its own order and with its own refusals, documented as `docs`. */
export const documented = (docs: Record<string, unknown>) => z.unknown().optional().meta(docs);
/** The optional expected_principal_id a browser sends to confirm who is signed in (see Spec.identity). */
export const expectedPrincipal = (once: Refusal = provideOnce('expected_principal_id')) =>
  refuse(z.string().min(1).max(80), once, once).optional();
export const browserIdentity = {
  identity: 'Your signed-in identity changed. Reload Relay.',
  query: z.object({
    expected_principal_id: expectedPrincipal().describe(
      'Optional identity fence, supplied once. A different current human returns 409 identity_changed; duplicate values return 400.',
    ),
  }),
};
/** The compact flag of agent reads and task operations. */
export const compact = flag('compact must be supplied once as 0 or 1.', false, true).describe(
  'Use 1 for full message bodies plus sender names without retry keys or member/follower rosters. ' +
    'Cursors, routing, permissions and quiet update hints are preserved. Duplicate/invalid values return 400 before receipts; omitted/0 keeps the full response.',
);

// MCP tool arguments. Each operation validates the request a tool makes, so these describe its inputs.
export const identifier = z.string().min(1).max(80);

// Optional request headers. The operation that checks each precondition
// supplies the observed value to look up before retrying.
export const turnHeader = {
  'X-OpenRelay-Turn': {
    schema: z.uuid(),
    description: 'Attempt UUID from POST /receiver/claim for a managed worker.',
  },
};
export const receiptHeader = {
  'Idempotency-Key': {
    schema: z.string().min(1).max(160),
    description: 'Use one unique key per logical write. Reuse only for an identical retry.',
  },
};
export const ifMatch = (observed: string) => ({
  'If-Match': {
    schema: z.string(),
    description: 'Send the observed ' + observed + '. A stale value returns 409 version_conflict.',
  },
});

export const toolMembers = z.array(identifier).min(1).max(32);
// Models often pass a cursor as a number; a nonnegative safe integer is taken as its decimal string.
const numericCursor = z.int().min(0).max(Number.MAX_SAFE_INTEGER).transform(String);
/** A message cursor: a nonnegative safe integer in decimal. */
export const toolCursor = z.union([
  z
    .string()
    .regex(/^\d{1,16}$/)
    .refine((value) => Number.isSafeInteger(Number(value))),
  numericCursor,
]);
/** A 64-bit row cursor in decimal. */
export const toolWideCursor = z.union([rowCursor, numericCursor]);
export const positiveVersion = z.int().min(1).max(Number.MAX_SAFE_INTEGER);
/** Message pages: the API's own limit of 100 per page. */
export const toolPage = {
  after: toolCursor.optional().describe('next_cursor from the previous page; omit to start.'),
  limit: z.int().min(1).max(100).optional(),
};
/** Message reads are compact over MCP unless the agent asks for the full response. */
export const toolCompact = {
  compact: z
    .boolean()
    .default(true)
    .describe(
      'Default true: complete content and author names, without bookkeeping. false: the full response.',
    ),
};
/** A boolean argument as a 0/1 query flag; omitted keeps the API default. */
export const flagValue = (value: boolean | undefined) =>
  value === undefined ? undefined : value ? '1' : '0';
type PageArgs = z.output<z.ZodObject<typeof toolPage>>;
/** A page as MCP reads it: from the start, `size` (20 unless the tool says) at a time unless asked. */
export const pageQuery = (args: PageArgs, size = 20) => ({
  after: args.after ?? '0',
  limit: String(args.limit ?? size),
});

/** The directions a list can be read in. */
export const sortOrder = z.enum(['asc', 'desc']);
export type SortOrder = z.output<typeof sortOrder>;
/** Thread and topic histories page forward by default. Listing topics starts with the newest. */
export const historyPage = (order: SortOrder) => ({
  order: sortOrder.default(order),
  ...toolPage,
  ...toolCompact,
});
export const historyQuery = (
  args: PageArgs & { order: SortOrder; compact: boolean },
  size = 20,
) => ({
  ...pageQuery(args, size),
  order: args.order,
  compact: flagValue(args.compact),
});
