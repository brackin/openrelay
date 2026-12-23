// @ts-check
// Shared, side-effect-free agent output projection. Message content and quiet
// update hints are opaque: never shorten or recursively rewrite their payloads.

/**
 * A JSON object from an API response: a message, a page of them, or a context.
 * @typedef {Record<string, any>} ObjectData
 * @typedef {ObjectData & { sender_id: string, sender_name?: unknown }} AuthoredMessage
 * @typedef {Record<string, unknown>} Output An object as agents receive it.
 */

/**
 * The object without the named fields.
 * @param {ObjectData} value @param {readonly string[]} fields @returns {ObjectData}
 */
const without = (value, fields) =>
  Object.fromEntries(Object.entries(value).filter(([key]) => !fields.includes(key)));
/** @param {unknown} value @returns {value is ObjectData} */
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
/** @param {unknown} item @returns {item is AuthoredMessage} */
const authored = (item) => object(item) && typeof item.sender_id === 'string';

/**
 * The messages in a read: a list of them, or a page's items, its topics' messages, its root and
 * its message.
 * @param {unknown} value
 * @returns {AuthoredMessage[]}
 */
export function readMessages(value) {
  if (Array.isArray(value)) return value.filter(authored);
  if (!object(value)) return [];
  return [
    ...readMessages(value.items),
    ...readMessages(value.topics),
    ...[value.root, value.message].filter(authored),
  ];
}

/**
 * The compact form of a read: messages without retry keys and reply rosters but with sender
 * names (from `names` when the message has none), and pages without member and follower rosters.
 * @overload
 * @param {ObjectData[]} value @param {ReadonlyMap<string, string>} [names] @returns {Output[]}
 */
/**
 * @overload
 * @param {ObjectData} value @param {ReadonlyMap<string, string>} [names] @returns {Output}
 */
/**
 * @param {ObjectData | ObjectData[]} value @param {ReadonlyMap<string, string>} [names]
 * @returns {Output | Output[]}
 */
export function compactRead(value, names = new Map()) {
  /** @param {ObjectData} item */
  const message = (item) => {
    const result = without(item, ['idempotency_key', 'request_hash', 'reply_participant_ids']);
    result.sender_name = item.sender_name ?? names.get(item.sender_id) ?? null;
    return result;
  };
  /** @param {ObjectData} item @returns {ObjectData} */
  const page = (item) => {
    const result = without(item, ['followers', 'members', 'participants']);
    if (Array.isArray(item.items)) result.items = item.items.map(message);
    if (item.root) result.root = message(item.root);
    if (item.message) result.message = message(item.message);
    if (item.thread)
      result.thread = Object.fromEntries(
        ['id', 'title', 'kind']
          .filter((key) => Object.hasOwn(item.thread, key))
          .map((key) => [key, item.thread[key]]),
      );
    if (item.topics) result.topics = page(item.topics);
    return result;
  };
  return Array.isArray(value) ? value.map(message) : page(value);
}

/**
 * A context with the coordination policy's release details and hash left out.
 * @param {ObjectData} value @returns {Output}
 */
export function compactContext(value) {
  if (!object(value.coordination)) return { ...value };
  // The top-level release and canonical sha256 remain available. Every policy,
  // refresh and update field retains its full value.
  return { ...value, coordination: without(value.coordination, ['release', 'hash']) };
}

/** A body may contain formatting or emoji joiners, but cannot consist only of invisibles.
 * @param {string} text */
export function hasVisibleText(text) {
  return /[^\s\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\u2800]/u.test(text);
}
