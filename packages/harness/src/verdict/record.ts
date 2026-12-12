/**
 * The verdict record and where it lives: `<dir>/<branch-or-head>/<reviewer>.json`,
 * one file per reviewer per branch, replaced by each new `record`. Reviewer names are
 * case-insensitive: the file is named from the lower-cased name, so `Gate` and `gate` are one
 * file on every file system. The reviewer
 * and the branch both come from the caller, so both are turned into ONE safe
 * path segment before they touch a path, and the resulting path is checked to
 * sit inside `<dir>` as a last line of defence.
 */
import { createHash } from 'node:crypto';
import path from 'node:path';

export const VERDICT_SCHEMA_VERSION = 1;

export interface IVerdictRecord {
  schemaVersion: 1;
  reviewer: string;
  model?: string;
  verdict: string;
  commit: string;
  fingerprint: string;
  base?: string;
  recordedAt: string;
  outputSha256: string;
}

/** A reviewer name that is already a safe single segment. */
const REVIEWER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

/** Folds ASCII letters only, so a non-ASCII look-alike (the Kelvin sign) never equals a letter. */
function foldAscii(name: string): string {
  return name.replace(/[A-Z]/gu, (c) => c.toLowerCase());
}

/** Whether two reviewer names are the same reviewer (they differ at most by ASCII case). */
export function sameReviewer(a: string, b: string): boolean {
  return foldAscii(a) === foldAscii(b);
}

/** Whether `name` can be a reviewer (and so a file name) as is. */
export function isValidReviewer(name: string): boolean {
  return REVIEWER_NAME.test(name) && !name.includes('..');
}

/**
 * One safe directory segment for a branch (or `HEAD`): the branch with its unsafe runs turned
 * into `-` and lower-cased (for reading only), then a 12 hex digit hash of the exact original
 * name. The hash is always appended, so no name can equal another name's segment (`feat/x` and
 * a branch called like its cleaned form), and it is lower-case hex of the exact name, so two
 * names that differ only by case stay apart even on a case-insensitive file system.
 */
export function branchSegment(branch: string): string {
  const cleaned = branch
    .replace(/[^A-Za-z0-9._-]+/gu, '-')
    .replace(/^[.-]+/u, '')
    .replace(/\.\.+/gu, '.')
    .slice(0, 80)
    .toLowerCase();
  const tag = createHash('sha256').update(branch).digest('hex').slice(0, 12);
  return `${cleaned === '' ? 'branch' : cleaned}-${tag}`;
}

/** The record file for a reviewer on a branch, or an error when it would leave `dir`. */
export function recordPath(
  dir: string,
  branch: string,
  reviewer: string,
  segment: (branch: string) => string = branchSegment,
): { path: string } | { error: string } {
  if (!isValidReviewer(reviewer)) {
    return {
      error: `reviewer ${JSON.stringify(reviewer)} is not a plain name (letters, digits, dot, dash and underscore, at most 64, starting with a letter or digit)`,
    };
  }
  return contained(dir, path.join(segment(branch), `${foldAscii(reviewer)}.json`));
}

/** `rel` under `dir` as an absolute path, or an error when it would leave `dir`. */
export function contained(dir: string, rel: string): { path: string } | { error: string } {
  const root = path.resolve(dir);
  const file = path.resolve(root, rel);
  const back = path.relative(root, file);
  if (back === '' || back.startsWith('..') || path.isAbsolute(back)) {
    return { error: `${file} is outside ${root}` };
  }
  return { path: file };
}

/** Why a parsed JSON value is not a usable record, or `null` when it is one. */
export function recordProblem(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'it is not a JSON object';
  }
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== VERDICT_SCHEMA_VERSION) {
    return `its schemaVersion is not ${VERDICT_SCHEMA_VERSION}`;
  }
  for (const key of [
    'reviewer',
    'verdict',
    'commit',
    'fingerprint',
    'recordedAt',
    'outputSha256',
  ]) {
    if (typeof record[key] !== 'string' || record[key] === '') return `its ${key} is missing`;
  }
  return null;
}

export function serializeRecord(record: IVerdictRecord): string {
  return `${JSON.stringify(record, null, 2)}\n`;
}
