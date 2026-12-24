// MCP OAuth parameters: the scope, lifetimes and public-endpoint headers, and the checks each OAuth
// parameter passes, refused in RFC 6749's form.
import { fail } from '../security';

export const SCOPE = 'agent:chat';
export const ACCESS_SECONDS = 3600;
export const GRANT_SECONDS = 30 * 86400;
export const now = () => new Date().toISOString();
export const later = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
export const publicHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Cache-Control': 'no-store',
  Pragma: 'no-cache',
};
export function bad(code: string, message: string, status = 400): never {
  fail(status, code, message);
}
/** Text that is present, at most `max` characters and free of control characters. */
export function textParam(value: unknown, field: string, max: number): string {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > max ||
    /[\u0000-\u001f\u007f]/.test(value)
  )
    bad('invalid_request', `Invalid ${field}.`);
  return value;
}
/** A query or form parameter, given once. */
export function parameter(params: URLSearchParams, field: string, max = 2048) {
  if (params.getAll(field).length > 1) bad('invalid_request', `Repeated ${field}.`);
  return textParam(params.get(field), field, max);
}
/** An optional parameter: empty when absent or sent without a value (RFC 6749 §3.1), otherwise checked as any other. */
export const optionalParameter = (params: URLSearchParams, field: string, max: number) =>
  params.getAll(field).some(Boolean) ? parameter(params, field, max) : '';
/** The MCP audience the client asked for, which must be this server's. */
export function resource(value: string, expected: string) {
  // A single audience also supports older MCP clients that omit RFC 8707's parameter.
  if (!value) return expected;
  let supplied: URL;
  try {
    supplied = new URL(value);
  } catch {
    bad('invalid_target', 'This connection is only for this Relay server.');
  }
  if (supplied.href !== expected)
    bad('invalid_target', 'This connection is only for this Relay server.');
  return expected;
}
export function scope(value: string) {
  if (value && value.trim() !== SCOPE) bad('invalid_scope', `Only ${SCOPE} is supported.`);
  return SCOPE;
}
