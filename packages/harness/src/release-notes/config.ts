/*
 * The committed configuration of the release notes, `.noctcore/release-notes.json`:
 *
 *   {
 *     "repo": "noctcore/auth",
 *     "site": "https://noctcore.github.io/auth",
 *     "shape": "fixed",
 *     "packages": ["@noctcore/auth", "@noctcore/auth-nestjs"],
 *     "label": "`@noctcore/auth*`",
 *     "preOneWarning": "Early 0.x releases are not meant for production apps yet.",
 *     "changelog": "CHANGELOG.md",
 *     "data": "changelog/releases.json"
 *   }
 *
 * `label`, `preOneWarning`, `changelog` and `data` are optional. An unknown key
 * is refused, so a typo cannot silently fall back to a default.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import type { ReleaseNotesConfig } from './types.js';

/** Where the configuration lives, relative to the repository root. */
export const RELEASE_NOTES_CONFIG = '.noctcore/release-notes.json';
export const DEFAULT_CHANGELOG = 'CHANGELOG.md';
export const DEFAULT_DATA = 'changelog/releases.json';

const KEYS = new Set([
  '$schema',
  'repo',
  'site',
  'shape',
  'packages',
  'label',
  'preOneWarning',
  'changelog',
  'data',
]);
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const PACKAGE = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/u;

/** The site URL without its trailing slashes (a loop, so no input makes it slow). */
function withoutTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end -= 1;
  return value.slice(0, end);
}

function relativeFile(value: unknown, key: string, fallback: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`"${key}" must be a file path relative to the repository root`);
  }
  const normal = path.posix.normalize(value.replace(/\\/gu, '/'));
  if (path.posix.isAbsolute(normal) || normal === '..' || normal.startsWith('../')) {
    throw new Error(`"${key}" must stay inside the repository, got ${JSON.stringify(value)}`);
  }
  return normal;
}

/** Checks a parsed configuration and fills in the defaults. Throws, naming the field, on anything wrong. */
export function parseReleaseNotesConfig(raw: unknown): ReleaseNotesConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('the configuration must be a JSON object');
  }
  const value = raw as Record<string, unknown>;
  for (const key of Object.keys(value)) {
    if (!KEYS.has(key)) throw new Error(`unknown key "${key}"`);
  }
  const { repo, site, shape, packages, label, preOneWarning } = value;
  if (
    typeof repo !== 'string' ||
    !REPO.test(repo) ||
    repo.split('/').some((p) => /^\.{1,2}$/u.test(p))
  ) {
    throw new Error('"repo" must be owner/name, such as noctcore/auth');
  }
  if (typeof site !== 'string' || !/^https:\/\/[^\s/]+(?:\/[^\s]*)?$/u.test(site)) {
    throw new Error('"site" must be the https URL of the docs site');
  }
  if (shape !== 'fixed' && shape !== 'independent') {
    throw new Error('"shape" must be "fixed" or "independent"');
  }
  if (
    !Array.isArray(packages) ||
    packages.length === 0 ||
    !packages.every((name): name is string => typeof name === 'string' && PACKAGE.test(name))
  ) {
    throw new Error('"packages" must list the published package names');
  }
  if (new Set(packages).size !== packages.length)
    throw new Error('"packages" names a package twice');
  if (label !== undefined && typeof label !== 'string') throw new Error('"label" must be a string');
  if (preOneWarning !== undefined && preOneWarning !== null && typeof preOneWarning !== 'string') {
    throw new Error('"preOneWarning" must be a string or null');
  }
  return {
    repo,
    site: withoutTrailingSlashes(site),
    shape,
    packages: [...packages],
    label: label ?? '',
    preOneWarning: preOneWarning === undefined || preOneWarning === '' ? null : preOneWarning,
    changelog: relativeFile(value['changelog'], 'changelog', DEFAULT_CHANGELOG),
    data: relativeFile(value['data'], 'data', DEFAULT_DATA),
  };
}

/**
 * Reads and checks the configuration of the repository at `root`, from
 * `.noctcore/release-notes.json` or the file `configPath` names (relative to
 * `root`). Throws when it is missing or wrong: a repository that runs the
 * release notes must have one.
 */
export function loadReleaseNotesConfig(
  root: string,
  configPath = RELEASE_NOTES_CONFIG,
): ReleaseNotesConfig {
  const file = path.resolve(root, configPath);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new Error(`no release notes configuration at ${configPath}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `${configPath} is not JSON: ${error instanceof Error ? error.message : String(error)}`,
      {
        cause: error,
      },
    );
  }
  try {
    return parseReleaseNotesConfig(raw);
  } catch (error) {
    throw new Error(`${configPath}: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
}
