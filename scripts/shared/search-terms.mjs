// @ts-check
// SQLite decides which messages match. Excerpts and browser highlights use the
// same word boundaries and prefixes, without rewriting the text that is shown.

/** @param {string} query */
export function searchTerms(query) {
  /** @type {Map<string,string>} */
  const tokens = new Map();
  for (const word of query.normalize('NFC').match(/[\p{L}\p{N}]+/gu) ?? [])
    tokens.set(word.toLowerCase(), word);
  return [...tokens.values()];
}

// Remove Latin accents from precomposed letters one character at a time.
// Folding the whole string or lowercasing it could move the offsets (e.g. İ).
/** @param {string} text */
function foldLatin(text) {
  return text.replace(/[^\x00-\x7f]/gu, (letter) =>
    /\p{Script=Latin}/u.test(letter) ? letter.normalize('NFD').replace(/\p{M}/gu, '') : letter,
  );
}

/** Compile once per search. searchTerms supplies literal letters and digits only.
 * @param {string[]} terms */
export function prefixMatches(terms) {
  const prefixes = terms
    .map((term) => foldLatin(term).replace(/\p{Script=Latin}/gu, '$&\\p{M}*'))
    .sort((a, b) => b.length - a.length);
  const pattern = new RegExp(
    String.raw`(?<![\p{L}\p{M}\p{N}\p{Co}])(?:${prefixes.join('|')})`,
    'giu',
  );
  /** @param {string} text */
  return function* matches(text) {
    if (!prefixes.length) return;
    for (const match of foldLatin(text).matchAll(pattern))
      yield { start: match.index, end: match.index + match[0].length };
  };
}

/** Older servers may ignore before and repeat the newest matches.
 * @param {{query:string,items:{seq:number}[]}} page @param {string} query @param {number} [before] */
export function isSearchPage(page, query, before = Infinity) {
  if (page?.query !== query || !Array.isArray(page.items)) return false;
  let upper = before;
  for (const hit of page.items) {
    if (!Number.isSafeInteger(hit?.seq) || hit.seq <= 0 || hit.seq >= upper) return false;
    upper = hit.seq;
  }
  return true;
}
