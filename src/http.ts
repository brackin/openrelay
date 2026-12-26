// Shared HTTP response helper for the API modules.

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
