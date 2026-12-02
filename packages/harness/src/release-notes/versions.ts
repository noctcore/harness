/*
 * Semantic versions as the release notes need them: order (with prerelease
 * identifiers compared as semver 2.0.0 does), and two questions about one
 * version. No range logic: changesets decides the versions.
 */

interface Parsed {
  readonly core: readonly [number, number, number];
  readonly pre: string | null;
}

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u;

function parseVersion(version: string): Parsed {
  const match = VERSION.exec(version);
  if (match === null) throw new Error(`not a version: ${version}`);
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ?? null,
  };
}

/** Whether a string is a version these functions read. */
export function isVersion(version: string): boolean {
  return VERSION.test(version);
}

/** A version with a prerelease part, such as `1.0.0-rc.0`. */
export function isPrerelease(version: string): boolean {
  return parseVersion(version).pre !== null;
}

/** A `0.x` version. A `1.0.0` release candidate is not one: it is already the 1.0 API. */
export function isBelowOne(version: string): boolean {
  return parseVersion(version).core[0] < 1;
}

function comparePre(left: string, right: string): number {
  const leftIds = left.split('.');
  const rightIds = right.split('.');
  for (let index = 0; index < Math.max(leftIds.length, rightIds.length); index += 1) {
    const l = leftIds[index];
    const r = rightIds[index];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    if (l === r) continue;
    const ln = /^\d+$/u.test(l);
    const rn = /^\d+$/u.test(r);
    if (ln && rn) return Number(l) - Number(r);
    if (ln !== rn) return ln ? -1 : 1;
    return l < r ? -1 : 1;
  }
  return 0;
}

/** Semver order: negative when `a` is older than `b`, positive when newer. */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (let index = 0; index < 3; index += 1) {
    const diff = (left.core[index] ?? 0) - (right.core[index] ?? 0);
    if (diff !== 0) return diff;
  }
  if (left.pre === right.pre) return 0;
  if (left.pre === null) return 1;
  if (right.pre === null) return -1;
  return comparePre(left.pre, right.pre);
}
