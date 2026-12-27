// @ts-check
// One rule for API writes, browser composers, CLI input and managed replies.
export const MAX_TEXT_BYTES = 16_384;
const utf8 = new TextEncoder();

/** A body may contain formatting or emoji joiners, but cannot consist only of invisibles.
 * @param {string} text */
export function hasVisibleText(text) {
  return /[^\s\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\u2800]/u.test(text);
}

// Each UTF-16 code unit needs at most three UTF-8 bytes. Short messages need no buffer.
/** @param {string} text */
export const messageTooLong = (text) =>
  text.length > MAX_TEXT_BYTES ||
  (text.length > MAX_TEXT_BYTES / 3 && utf8.encode(text).byteLength > MAX_TEXT_BYTES);

/** Clip at a character boundary. @param {string} text */
export function fitMessage(text) {
  if (text.length <= MAX_TEXT_BYTES / 3) return text;
  const { read } = utf8.encodeInto(text, new Uint8Array(MAX_TEXT_BYTES));
  return text.slice(0, read);
}

/** @param {unknown} content @returns {content is string} */
export const isMessageText = (content) =>
  typeof content === 'string' && !messageTooLong(content) && hasVisibleText(content);
