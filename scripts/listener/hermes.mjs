// @ts-check
// The standalone CLI has no runtime dependencies. Read only the two mapping
// keys and single-line scalar used for the Hermes workspace.
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

/** @param {string} text */
function unquoteDouble(text) {
  try {
    const value = JSON.parse(text);
    return typeof value === 'string' ? value : null;
  } catch {
    return text.slice(1, -1);
  }
}
/** Parses a single-line YAML scalar for Hermes terminal.cwd. @param {string} raw */
function parseYamlScalar(raw) {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  if (trimmed[0] === "'") {
    const m = /^'((?:[^']|'')*)'(?:\s*(?:#.*)?)?$/.exec(trimmed);
    return m ? m[1].replaceAll("''", "'") : null;
  }
  if (trimmed[0] === '"') {
    const m = /^"((?:[^"\\]|\\.)*)"(?:\s*(?:#.*)?)?$/.exec(trimmed);
    return m ? unquoteDouble('"' + m[1] + '"') : null;
  }
  return trimmed.split(/\s+#/, 1)[0].trim();
}
const terminalKey = /^(?:terminal|"terminal"|'terminal')\s*:(.*)$/s;
const cwdKey = /^(?:cwd|"cwd"|'cwd')\s*:(.*)$/s;

/** Skip a quoted YAML value, including escaped or doubled quotes.
 * @param {string} text @param {number} start */
function quoteEnd(text, start) {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i++) {
    if (quote === '"' && text[i] === '\\') i++;
    else if (text[i] === quote) {
      if (quote === "'" && text[i + 1] === "'") i++;
      else return i;
    }
  }
  return text.length;
}

/** Only commas and brackets outside quotes and comments structure a flow mapping.
 * @param {string} text */
function* flowPunctuation(text) {
  for (let i = 1; i < text.length; i++) {
    const ch = text[i];
    if (/['"]/.test(ch) && /[\s:[{,]/.test(text[i - 1])) i = quoteEnd(text, i);
    else if (ch === '#' && /\s/.test(text[i - 1])) {
      i = text.indexOf('\n', i);
      if (i === -1) return;
    } else if ('{},[]'.includes(ch)) yield i;
  }
}

/** Read a direct field, ignoring keys nested in other settings.
 * @param {string} text @param {RegExp} key */
function flowField(text, key) {
  let start = 1,
    depth = 1,
    value = '';
  for (const i of flowPunctuation(text)) {
    const ch = text[i];
    if ('{['.includes(ch)) depth++;
    if (depth === 1 && (ch === ',' || ch === '}')) {
      const field = text
        .slice(start, i)
        .trimStart()
        .replace(/^#[^\n]*\n/, '')
        .trim();
      const match = key.exec(field);
      if (match) value = match[1].trim();
      if (ch === '}') return value;
      start = i + 1;
    }
    if ('}]'.includes(ch)) depth--;
  }
  return '';
}

/** @param {string} line */
const indent = (line) => line.length - line.trimStart().length;

/** A block stops at its next sibling. @param {string[]} lines @param {number} index */
function blockValue(lines, index) {
  const base = indent(lines[index]);
  let end = index + 1;
  while (end < lines.length && indent(lines[end]) > base) end++;
  return lines.slice(index + 1, end).join('\n');
}

/** Extract one mapping value.
 * @param {string} text @param {RegExp} key */
function field(text, key) {
  const lines = text.split(/\r?\n/).filter((line) => !/^\s*(?:#.*|---)?$/.test(line));
  if (!lines.length) return '';
  if (lines[0].trimStart().startsWith('{')) return flowField(lines.join('\n').trimStart(), key);

  const base = indent(lines[0]);
  for (const [index, line] of lines.entries()) {
    if (indent(line) !== base) continue;
    const match = key.exec(line.trimStart());
    if (!match) continue;
    const inline = match[1].trim();
    if (inline.startsWith('{')) return [inline, ...lines.slice(index + 1)].join('\n');
    if (inline && !inline.startsWith('#')) return inline;
    return blockValue(lines, index);
  }
  return '';
}

/** @param {string} path */
async function existingDirectory(path) {
  try {
    return (await stat(path)).isDirectory() ? resolve(path) : null;
  } catch {
    return null;
  }
}
/** @param {string} path */
async function readSmallFile(path) {
  try {
    const info = await stat(path);
    return info.isFile() && info.size <= 262144 ? await readFile(path, 'utf8') : null;
  } catch {
    return null;
  }
}
const IGNORED_CWD = new Set(['', '.', 'null', '~']);
/**
 * Reads Hermes's configured terminal.cwd from $HERMES_HOME/config.yaml when present and valid.
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<string | null>}
 */
export async function hermesWorkspace(env = process.env) {
  const home = env.HOME || homedir();
  const text = await readSmallFile(join(env.HERMES_HOME || join(home, '.hermes'), 'config.yaml'));
  if (!text) return null;
  const value = parseYamlScalar(field(field(text, terminalKey), cwdKey));
  if (!value || IGNORED_CWD.has(value)) return null;
  const expanded = value.startsWith('~/') ? join(home, value.slice(2)) : value;
  return isAbsolute(expanded) ? existingDirectory(expanded) : null;
}
