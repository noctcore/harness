/*
 * Reads a changeset file the way `changeset version` does (`@changesets/parse`
 * 1.0.0), without its YAML dependency: the package has no runtime dependencies.
 *
 * The front matter is found with changesets' own pattern, and read as the YAML
 * changesets accepts there: a mapping from package name to bump, block style
 * (one `name: bump` per line) or one flow mapping (`{ name: bump }`), with
 * plain, single-quoted or double-quoted names and values, `#` comments and
 * blank lines, and CRLF or LF line endings. What changesets refuses is refused
 * here too: no front matter, an empty file, a value that is not one of major,
 * minor, patch or none, an empty name, a name given twice. YAML beyond a flat
 * mapping (sequences, nesting, anchors, tags, block scalars) is refused with a
 * message saying so: no changeset written by the changesets CLI uses it.
 */
import type { Changeset, ChangesetRelease } from './types.js';

const isSpace = (char: string | undefined): boolean => char !== undefined && /\s/u.test(char);

/**
 * The front matter and the text after it, found the way `@changesets/parse`'s
 * pattern `/\s*---([^]*?)\r?\n\s*---(\s*(?:\n|$)[^]*)/` finds them, by a linear
 * scan instead of that pattern (which backtracks badly on some inputs). Only
 * the first `---` can open: a later one would need a closing line even further
 * on, which would close the first as well. It is closed by the first newline
 * followed by blank space and `---`, where that `---` is followed by blank
 * space that holds a newline or runs to the end. Null when there is none.
 */
function splitFrontMatter(contents: string): { front: string; rest: string } | null {
  const length = contents.length;
  const open = contents.indexOf('---');
  if (open < 0) return null;
  let newline = contents.indexOf('\n', open + 3);
  while (newline >= 0) {
    let close = newline + 1;
    while (isSpace(contents[close])) close += 1;
    if (contents.startsWith('---', close)) {
      let after = close + 3;
      let ends = false;
      while (after < length && isSpace(contents[after])) {
        if (contents[after] === '\n') {
          ends = true;
          break;
        }
        after += 1;
      }
      if (ends || after >= length) {
        const end =
          newline - 1 >= open + 3 && contents[newline - 1] === '\r' ? newline - 1 : newline;
        return { front: contents.slice(open + 3, end), rest: contents.slice(close + 3) };
      }
    }
    // Every newline in the blank run just skipped leads to the same place.
    newline = contents.indexOf('\n', Math.max(close, newline + 1));
  }
  return null;
}
const BUMPS = new Set(['major', 'minor', 'patch', 'none']);

/** A scalar and where the text after it starts. */
interface Scanned {
  readonly value: string | null;
  readonly quoted: boolean;
  readonly end: number;
}

function fail(message: string): never {
  throw new Error(`could not parse changeset - ${message}`);
}

/** A single-quoted scalar starting at `start` (the quote): `''` is one quote. */
function singleQuoted(text: string, start: number): Scanned {
  let value = '';
  let index = start + 1;
  while (index < text.length) {
    const char = text[index];
    if (char === "'") {
      if (text[index + 1] === "'") {
        value += "'";
        index += 2;
        continue;
      }
      return { value, quoted: true, end: index + 1 };
    }
    value += char;
    index += 1;
  }
  return fail('invalid YAML in frontmatter: a single-quoted value is not closed');
}

const ESCAPES: Readonly<Record<string, string>> = {
  '0': '\0',
  a: '\x07',
  b: '\b',
  t: '\t',
  '\t': '\t',
  n: '\n',
  v: '\v',
  f: '\f',
  r: '\r',
  e: '\x1b',
  ' ': ' ',
  '"': '"',
  '/': '/',
  '\\': '\\',
  N: '\u0085',
  _: ' ',
  L: ' ',
  P: ' ',
};

const HEX_LENGTH: Readonly<Record<string, number>> = { x: 2, u: 4, U: 8 };

/** A double-quoted scalar starting at `start` (the quote), with YAML's escapes. */
function doubleQuoted(text: string, start: number): Scanned {
  let value = '';
  let index = start + 1;
  while (index < text.length) {
    const char = text[index] ?? '';
    if (char === '"') return { value, quoted: true, end: index + 1 };
    if (char !== '\\') {
      value += char;
      index += 1;
      continue;
    }
    const code = text[index + 1] ?? '';
    const hex = HEX_LENGTH[code];
    if (hex !== undefined) {
      const digits = text.slice(index + 2, index + 2 + hex);
      if (!new RegExp(`^[0-9A-Fa-f]{${hex}}$`, 'u').test(digits)) {
        fail(`invalid YAML in frontmatter: a bad \\${code} escape`);
      }
      value += String.fromCodePoint(Number.parseInt(digits, 16));
      index += 2 + hex;
      continue;
    }
    const escaped = ESCAPES[code];
    if (escaped === undefined) fail(`invalid YAML in frontmatter: an unknown escape \\${code}`);
    value += escaped;
    index += 2;
  }
  return fail('invalid YAML in frontmatter: a double-quoted value is not closed');
}

/** YAML's plain scalars that the core schema reads as something other than a string. */
function plainValue(raw: string): string | null {
  if (raw === '' || raw === '~' || /^(?:null|Null|NULL)$/u.test(raw)) return null;
  return raw;
}

/** Skips spaces and tabs from `index`. */
function skipBlanks(text: string, index: number): number {
  let at = index;
  while (text[at] === ' ' || text[at] === '\t') at += 1;
  return at;
}

/** The rest of a line after a scalar must be blank or a comment. */
function expectLineEnd(line: string, index: number): void {
  const at = skipBlanks(line, index);
  if (at < line.length && line[at] !== '#') {
    fail(`invalid YAML in frontmatter: unexpected text after a value: ${JSON.stringify(line)}`);
  }
  if (at < line.length && at === index && index > 0) {
    fail('invalid YAML in frontmatter: a comment needs a space before its #');
  }
}

const UNSUPPORTED = /^(?:[-?]\s|[-?]$|[&*!|>%@`])/u;

/** One `name: bump` line of a block mapping. */
function blockPair(line: string): [string, string | null] {
  if (UNSUPPORTED.test(line)) {
    fail(
      `frontmatter must be an object mapping package names to version types, one "name: bump" per line; got ${JSON.stringify(line)}`,
    );
  }
  let name: string;
  let index: number;
  if (line.startsWith("'") || line.startsWith('"')) {
    const scanned = line.startsWith("'") ? singleQuoted(line, 0) : doubleQuoted(line, 0);
    name = scanned.value ?? '';
    index = skipBlanks(line, scanned.end);
    if (line[index] !== ':')
      fail(`invalid YAML in frontmatter: no ":" after ${JSON.stringify(name)}`);
    index += 1;
  } else {
    const colon = /:(?=[ \t]|$)/u.exec(line);
    if (colon === null)
      fail(`invalid YAML in frontmatter: no "name: bump" in ${JSON.stringify(line)}`);
    name = line.slice(0, colon.index).trimEnd();
    index = colon.index + 1;
    if (/[ \t]#/u.test(name))
      fail(`invalid YAML in frontmatter: a comment inside a name: ${JSON.stringify(line)}`);
  }
  if (index < line.length && line[index] !== ' ' && line[index] !== '\t') {
    fail(`invalid YAML in frontmatter: no space after ":" in ${JSON.stringify(line)}`);
  }
  index = skipBlanks(line, index);
  const rest = line.slice(index);
  if (rest.startsWith("'") || rest.startsWith('"')) {
    const scanned = rest.startsWith("'") ? singleQuoted(line, index) : doubleQuoted(line, index);
    expectLineEnd(line, scanned.end);
    return [name, scanned.value];
  }
  if (UNSUPPORTED.test(rest) || rest.startsWith('{') || rest.startsWith('[')) {
    fail(`a version type must be a plain word; got ${JSON.stringify(rest)}`);
  }
  const comment = /(?:^|[ \t])#/u.exec(rest);
  const raw = (comment === null ? rest : rest.slice(0, comment.index)).trim();
  return [name, plainValue(raw)];
}

/** Splits a flow mapping's inside on commas outside quotes. */
function flowItems(inside: string): string[] {
  const items: string[] = [];
  let current = '';
  let quote: string | null = null;
  for (let index = 0; index < inside.length; index += 1) {
    const char = inside[index] ?? '';
    if (quote !== null) {
      current += char;
      if (char === '\\' && quote === '"') {
        current += inside[index + 1] ?? '';
        index += 1;
      } else if (char === quote) {
        if (quote === "'" && inside[index + 1] === "'") {
          current += "'";
          index += 1;
        } else quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"') quote = char;
    if (char === ',') {
      items.push(current);
      current = '';
      continue;
    }
    if (char === '{' || char === '}' || char === '[' || char === ']') {
      fail('frontmatter must be a flat mapping of package names to version types');
    }
    current += char;
  }
  if (quote !== null) fail('invalid YAML in frontmatter: a quoted value is not closed');
  items.push(current);
  const trimmed = items.map((item) => item.trim());
  // YAML allows one trailing comma.
  if (trimmed.length > 1 && trimmed.at(-1) === '') trimmed.pop();
  if (trimmed.length === 1 && trimmed[0] === '') return [];
  if (trimmed.includes('')) fail('invalid YAML in frontmatter: an empty item in a flow mapping');
  return trimmed;
}

/** The lines of the front matter with comments and blank lines left out. */
function contentLines(frontMatter: string): string[] {
  return frontMatter
    .split(/\r?\n/u)
    .map((line) => line.replace(/\r$/u, ''))
    .filter((line) => {
      const trimmed = line.trim();
      return trimmed !== '' && !trimmed.startsWith('#');
    });
}

function readPairs(frontMatter: string): [string, string | null][] {
  const lines = contentLines(frontMatter);
  if (lines.length === 0) return [];
  const first = lines[0]?.trim() ?? '';
  if (first.startsWith('{')) {
    const joined = lines.map((line) => line.trim()).join(' ');
    const close = joined.lastIndexOf('}');
    if (close < 0) fail('invalid YAML in frontmatter: a flow mapping is not closed');
    const after = joined.slice(close + 1).trim();
    if (after !== '' && !after.startsWith('#')) {
      fail('invalid YAML in frontmatter: unexpected text after a flow mapping');
    }
    return flowItems(joined.slice(1, close)).map((item) => blockPair(item));
  }
  if (first.startsWith('[') || first.startsWith('- ') || first === '-') {
    fail('frontmatter must be an object mapping package names to version types, not a list');
  }
  const indent = /^[ \t]*/u.exec(lines[0] ?? '')?.[0] ?? '';
  // YAML refuses a tab where indentation is read, as changesets does.
  const tabIndent = (line: string): never =>
    fail(
      `invalid YAML in frontmatter: a tab indents this line; indent with spaces: ${JSON.stringify(line)}`,
    );
  if (indent.includes('\t')) tabIndent(lines[0] ?? '');
  const pairs: [string, string | null][] = [];
  // A value may sit on the next, more indented line (`name:` then `  minor`).
  let awaitingValue = false;
  for (const line of lines) {
    const own = line.startsWith(indent) && !/^[ \t]/u.test(line.slice(indent.length));
    const last = pairs.at(-1);
    if (!own && awaitingValue && last !== undefined && line.startsWith(indent)) {
      if (line.slice(indent.length).startsWith('\t')) tabIndent(line);
      const [, value] = blockPair(`x: ${line.trim()}`);
      pairs[pairs.length - 1] = [last[0], value];
      awaitingValue = false;
      continue;
    }
    if (!own) {
      fail(
        `frontmatter must be a flat mapping of package names to version types; an indented line is not supported: ${JSON.stringify(line)}`,
      );
    }
    const pair = blockPair(line.slice(indent.length).trimEnd());
    awaitingValue = pair[1] === null && !/:[ \t]*(?:~|null|Null|NULL)\b/u.test(line);
    pairs.push(pair);
  }
  return pairs;
}

/**
 * Parses a changeset file into the packages it releases and its text. Throws
 * on anything `changeset version` would refuse.
 */
export function parseChangesetFile(contents: string): Changeset {
  if (contents.trim() === '') fail('file is empty');
  const match = splitFrontMatter(contents);
  if (match === null) fail('missing or invalid frontmatter; a changeset starts with "---"');
  const { front: frontMatter, rest } = match;
  const seen = new Set<string>();
  const releases: ChangesetRelease[] = readPairs(frontMatter).map(([name, type]) => {
    if (seen.has(name)) fail(`invalid YAML in frontmatter: the package "${name}" is named twice`);
    seen.add(name);
    if (name.trim() === '') fail('invalid package name in frontmatter: an empty name');
    if (type === null) fail(`invalid release type for package "${name}": no version type`);
    if (!BUMPS.has(type)) {
      fail(
        `invalid version type ${JSON.stringify(type)} for package "${name}"; use major, minor, patch or none`,
      );
    }
    return { name, type: type as ChangesetRelease['type'] };
  });
  return { releases, body: rest.trim() };
}
