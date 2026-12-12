/*
 * A path-string glob for `exclude` lists. The lint-meta glob (`../lint-meta/glob.ts`)
 * walks the file system, so it cannot answer for a path that is gone (a deleted lockfile
 * is still a row of the diff) and it hides dot-directories; a diff budget needs to match
 * strings. Patterns are repo-relative with `/` separators and anchored at the repo root:
 *
 *   `*`   any run of characters inside one path segment (a leading dot is matched too)
 *   `?`   one character inside a segment
 *   `**`  as a whole segment: any number of segments, including none
 *   `{a,b}` alternatives (not nested)
 *
 * so `**` + `/routeTree.gen.ts` matches that file at any depth, `apps/api/src/@generated/**`
 * matches everything below that folder, and `pnpm-lock.yaml` matches only the root lockfile.
 */

const SPECIAL = /[.+^${}()|[\]\\/]/u;

function escapeChar(ch: string): string {
  return SPECIAL.test(ch) ? `\\${ch}` : ch;
}

/** One segment (no `/`) to regex source. `{a,b}` becomes an alternation. */
function segmentSource(segment: string): string {
  let source = '';
  let inBraces = false;
  for (const ch of segment) {
    if (ch === '*') source += '[^/]*';
    else if (ch === '?') source += '[^/]';
    else if (ch === '{' && !inBraces) {
      inBraces = true;
      source += '(?:';
    } else if (ch === '}' && inBraces) {
      inBraces = false;
      source += ')';
    } else if (ch === ',' && inBraces) source += '|';
    else source += escapeChar(ch);
  }
  if (inBraces) throw new Error(`the glob segment "${segment}" has an unclosed "{"`);
  return source;
}

/** Compile one glob to a matcher over repo-relative, forward-slashed paths. */
export function compileGlob(pattern: string): (path: string) => boolean {
  const cleaned = pattern.replace(/^\.\//u, '');
  if (cleaned === '') throw new Error('an exclude glob is empty');
  const segments = cleaned.split('/').filter((part) => part !== '');
  let source = '^';
  segments.forEach((segment, index) => {
    const last = index === segments.length - 1;
    if (segment === '**') {
      // Zero or more whole segments; a trailing `**` needs at least one below.
      source += last ? '.+' : '(?:[^/]+/)*';
    } else {
      source += segmentSource(segment) + (last ? '' : '/');
    }
  });
  const re = new RegExp(`${source}$`, 'u');
  return (path) => re.test(path);
}

/** A matcher true when any of `patterns` matches. Throws on an unusable pattern. */
export function compileGlobs(patterns: readonly string[]): (path: string) => boolean {
  const matchers = patterns.map(compileGlob);
  return (path) => matchers.some((match) => match(path));
}
