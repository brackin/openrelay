// @ts-check
// Older updaters validate a fixed distribution name and artifact keys before
// accepting a download. The HTTP API and the static manifest must agree.
export const currentPackage = 'openrelay-cli';
export const legacy = {
  client: '@agenticsworks/agentpeerchat',
  source: 'agentpeerchat',
  prefix: 'openrelay-legacy',
};
export const previous = {
  client: 'relay-chat-cli',
  source: 'relay-workspace',
  prefix: 'openrelay-previous',
};

// Keep the original package identity when upgrading an existing installation.
/** @type {Map<string, 'source' | 'legacySource' | 'previousSource'>} */
export const sourceArchives = new Map([
  ['openrelay', 'source'],
  [legacy.source, 'legacySource'],
  [previous.source, 'previousSource'],
]);
/** @type {Map<string, 'package' | 'legacyPackage' | 'previousPackage'>} */
export const packageArchives = new Map([
  [currentPackage, 'package'],
  [legacy.client, 'legacyPackage'],
  [previous.client, 'previousPackage'],
]);

/** @param {{artifacts: Record<string, unknown>}} release */
export function legacyRelease(release) {
  const { standalone, legacyPackage, legacySource, previousPackage, previousSource } =
    release.artifacts;
  return {
    ...release,
    name: legacy.source,
    artifacts: {
      standalone,
      package: legacyPackage,
      source: legacySource,
      relay: previousPackage,
      relaySource: previousSource,
    },
  };
}
