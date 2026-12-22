// Agent-facing read shaping: the compact=0|1 flag and compact message output for agents.
import type { Env } from './types';
import { fail } from './security';
import { compactRead, readMessages } from '../scripts/message-output.mjs';
import { many, shape, text } from './db';

export function compactOutput(url: URL): boolean {
  const values = url.searchParams.getAll('compact');
  if (values.length > 1 || values.some((value) => value !== '0' && value !== '1'))
    fail(400, 'invalid_field', 'compact must be supplied once as 0 or 1.');
  return values[0] === '1';
}

// Call after access checks and normal body pagination. Resolve only authors of
// the bodies actually returned, never the directory or authors beyond the page.
// This projection does not write receipts, topic markers or acknowledgments.
export function agentRead(env: Env, value: Record<string, unknown>, compact: boolean) {
  if (!compact) return value;
  const senderIds = [
    ...new Set(
      readMessages(value)
        .filter((message) => typeof message.sender_name !== 'string')
        .map((message) => message.sender_id),
    ),
  ];
  const names = new Map<string, string>();
  if (senderIds.length) {
    const results = many(
      env.DB,
      shape({ id: text, name: text }),
      'SELECT id, name FROM principals WHERE id IN (SELECT value FROM json_each(?))',
      JSON.stringify(senderIds),
    );
    for (const person of results) names.set(person.id, person.name);
  }
  return compactRead(value, names);
}
