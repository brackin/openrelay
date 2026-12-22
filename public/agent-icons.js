// @ts-check
// Shared by the two setup forms and the server. Never infer an existing profile's icon.
export const agentIcons = /** @type {[string, string][]} */ ([
  ['preset:dots', 'Dot'],
  ['preset:grok', 'Grok Bot'],
  ['preset:muse', 'Muse'],
]);

/** @param {string} name */
export function suggestedAgentIcon(name) {
  const key = name.trim().toLowerCase().replace(/\s+/g, ' ');
  const label = key === 'dots' ? 'dot' : key === 'grok' || key === 'grokbot' ? 'grok bot' : key;
  return agentIcons.find(([, title]) => title.toLowerCase() === label)?.[0] ?? null;
}
