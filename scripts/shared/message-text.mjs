// @ts-check
/** A body may contain formatting or emoji joiners, but cannot consist only of invisibles.
 * @param {string} text */
export function hasVisibleText(text) {
  return /[^\s\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\u2800]/u.test(text);
}
