// Map Zod issues to OpenRelay's public error codes. Schema authors declare the rules here.
import { z } from 'zod/v4';
import { fail } from './security';

export type Refusal = { status?: number | undefined; code: string; message: string };
type Rule = {
  refusal: Refusal | undefined;
  once: Refusal | undefined;
  unknown: ((key: string) => Refusal) | undefined;
};
const rules = z.registry<Rule>();
/** Refuse any issue inside `schema` this way; a query parameter with `once` is also refused when repeated. */
export function refuse<T extends z.ZodType>(schema: T, refusal: Refusal, once?: Refusal): T {
  rules.add(schema, { refusal, once, unknown: undefined });
  return schema;
}
/** A JSON object that refuses its first unknown field by name, before any field value. */
export function strict<S extends z.ZodRawShape>(shape: S, unknown: (key: string) => Refusal) {
  const schema = z.strictObject(shape);
  rules.add(schema, { refusal: undefined, once: undefined, unknown });
  return schema;
}
/** Report a refinement's own refusal, for rules that depend on several values. Returns undefined so a
 * refinement can `return issue(...)` in place of a parsed value. */
export function issue(
  ctx: z.core.$RefinementCtx,
  { status, code, message }: Refusal,
  path: PropertyKey[] = [],
): undefined {
  ctx.addIssue({
    code: 'custom',
    message,
    path,
    params: { code, ...(status === undefined ? {} : { status }) },
  });
  return undefined;
}
/** A schema reached while following an issue's path, and how much of the path that used. */
type Step = { schema: z.core.$ZodType | undefined; depth: number };
/** An object schema's fields. */
const fieldsOf = (schema: z.ZodObject): z.core.$ZodShape => schema.shape;
/** One step inside `schema` toward `path[depth]`: through a wrapper or a pipe's input, or into an
 * object's field or an array's element, which uses one segment of the path. */
function inward(schema: z.core.$ZodType, path: PropertyKey[], depth: number): Step | undefined {
  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodPrefault
  )
    return { schema: schema.unwrap(), depth };
  if (schema instanceof z.ZodPipe) return { schema: schema.in, depth };
  if (depth >= path.length) return undefined;
  if (schema instanceof z.ZodObject)
    return { schema: fieldsOf(schema)[String(path[depth])], depth: depth + 1 };
  if (schema instanceof z.ZodArray) return { schema: schema.element, depth: depth + 1 };
  return undefined;
}
/** The rule for an issue at `path`: the outermost one at that depth, else the nearest one above it. */
function ruleAt(schema: z.core.$ZodType, path: PropertyKey[]): Rule | undefined {
  let found: Rule | undefined;
  let step: Step | undefined = { schema, depth: 0 };
  while (step?.schema !== undefined) {
    const rule = rules.get(step.schema);
    if (rule !== undefined && step.depth === path.length) return rule;
    found = rule ?? found;
    step = inward(step.schema, path, step.depth);
  }
  return found;
}
/** A refinement's own refusal, carried in its issue's params. */
function ownRefusal(problem: z.core.$ZodIssue): Refusal | undefined {
  if (problem.code !== 'custom' || typeof problem.params?.code !== 'string') return undefined;
  return {
    code: problem.params.code,
    message: problem.message,
    status: typeof problem.params.status === 'number' ? problem.params.status : undefined,
  };
}
function refusalOf(schema: z.core.$ZodType, problem: z.core.$ZodIssue): Refusal {
  const own = ownRefusal(problem);
  if (own !== undefined) return own;
  const rule = ruleAt(schema, problem.path);
  if (problem.code === 'unrecognized_keys' && rule?.unknown !== undefined)
    return rule.unknown(problem.keys[0] ?? '');
  return rule?.refusal ?? { code: 'invalid_field', message: problem.message };
}
function refuseWith({ status = 400, code, message }: Refusal): never {
  fail(status, code, message);
}
/** Unknown fields take precedence over invalid values in the same object. */
function invalid(schema: z.ZodType, error: z.ZodError): never {
  const issue = error.issues.find((item) => item.code === 'unrecognized_keys') ?? error.issues[0];
  if (!issue) throw error;
  refuseWith(refusalOf(schema, issue));
}

export function parse<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  return result.success ? result.data : invalid(schema, result.error);
}

/** Prepare field order and repeat rules once per operation. Never cache request values. */
export function queryReader<T extends z.ZodObject>(schema: T) {
  const fields = Object.entries(fieldsOf(schema)).map(([name, field]) => ({
    name,
    once: ruleAt(field, [])?.once,
  }));
  const unique = fields.filter((field) => field.once !== undefined);
  function rejectDuplicates(params: URLSearchParams) {
    for (const { name, once } of unique)
      if (once && params.getAll(name).length > 1) refuseWith(once);
  }

  function rejectInvalid(
    params: URLSearchParams,
    error: z.ZodError,
    checkedDuplicates: boolean,
  ): never {
    // Other reads report the first malformed or repeated field in declaration order.
    for (const { name, once } of fields) {
      if (!checkedDuplicates && once && params.getAll(name).length > 1) refuseWith(once);
      const problem = error.issues.find((item) => item.path[0] === name);
      if (problem) refuseWith(refusalOf(schema, problem));
    }
    return invalid(schema, error);
  }

  return (params: URLSearchParams, checkIdentity?: () => void): z.output<T> => {
    // An identity-fenced read rejects duplicates before it checks the caller.
    if (checkIdentity) {
      rejectDuplicates(params);
      checkIdentity();
    }

    const raw: Record<string, string> = {};
    for (const { name } of fields) {
      const value = params.get(name);
      if (value !== null) raw[name] = value;
    }
    const result = schema.safeParse(raw);
    if (result.success) {
      if (!checkIdentity) rejectDuplicates(params);
      return result.data;
    }
    return rejectInvalid(params, result.error, Boolean(checkIdentity));
  };
}
