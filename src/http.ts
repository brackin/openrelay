// Shared HTTP response and route-matching helpers for the API modules.

/** A route pattern's captures: its first group (the id) and any optional groups after it; undefined when the path does not match. */
export function captures(
  pattern: RegExp,
  path: string,
): [id: string, ...optional: (string | undefined)[]] | undefined {
  const match = pattern.exec(path);
  return match ? [match[1] ?? '', ...match.slice(2)] : undefined;
}

/**
 * A JSON API response. API data is private and changes often, so it is never cached unless a
 * caller overrides `Cache-Control` (coordination policy reads revalidate with ETags instead).
 */
export function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers,
    },
  });
}
