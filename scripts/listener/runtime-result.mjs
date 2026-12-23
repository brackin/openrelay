// @ts-check
// Only persist generic diagnostics: provider output can contain credentials.
/** @type {(line: string) => any} */
function jsonEvent(line) {
  try {
    const event = JSON.parse(line);
    return event && typeof event === 'object' ? event : undefined;
  } catch {
    return undefined;
  }
}
/** A failed turn, or a result that is an error or denied tools. */
const failure = (event) =>
  (event.type === 'result' && (event.is_error || event.permission_denials?.length)) ||
  event.type === 'turn.failed';
/** How each result protocol reports a successful turn. */
const completions = {
  codex: (event) => event.type === 'turn.completed',
  claude: (event) =>
    event.type === 'result' && event.subtype === 'success' && event.is_error === false,
};
/**
 * Accepts an independent runtime's JSON-lines output only when it reports success.
 * @param {string} output
 * @param {string | undefined} protocol The recipe's result_protocol, if any.
 */
export function validateRuntimeResult(output, protocol) {
  const completion = Object.hasOwn(completions, protocol ?? '') ? completions[protocol] : null;
  let completed = false;
  for (const line of output.split('\n')) {
    const event = jsonEvent(line);
    if (event === undefined) continue;
    if (failure(event))
      throw Error(
        'Model runtime failed or denied required tools. Messages remain pending; inspect runtime permissions.',
      );
    if (completion?.(event)) completed = true;
  }
  if (protocol && !completed)
    throw Error(
      'Model runtime did not report successful completion. Check runtime login and output format; messages remain pending.',
    );
}
