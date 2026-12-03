/*
 * The file and git side of the release notes: finding the workspace packages,
 * reading pending changesets, writing the data file, the root CHANGELOG.md and
 * the pointer lines in package changelogs. No network.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { emptyReleaseData, parseReleaseData } from './data.js';
import { parseChangesetFile } from './front-matter.js';
import { emptyVersionPointer, renderRootChangelog, runPointer, versionPointer } from './render.js';
import type { PendingChangeset, ReleaseData, ReleaseNotesConfig } from './types.js';

/** Files in `.changeset/` that are not changesets. */
const IGNORED = new Set(['README.md', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md']);

function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** The workspace patterns of the root package.json (`workspaces` as a list or `{ packages }`). */
function workspacePatterns(root: string): string[] {
  const file = path.join(root, 'package.json');
  if (!existsSync(file)) return [];
  const manifest = readJson(file) as { workspaces?: unknown };
  const raw = Array.isArray(manifest.workspaces)
    ? manifest.workspaces
    : (manifest.workspaces as { packages?: unknown } | undefined)?.packages;
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : [];
}

/**
 * Every workspace package of the repository by name, with its directory
 * relative to `root`. Patterns are a directory (`site`) or a directory of
 * packages (`packages/*`); a negated pattern is skipped. The root package
 * counts too.
 */
export function workspacePackages(root: string): Map<string, string> {
  const found = new Map<string, string>();
  const add = (dir: string): void => {
    const file = path.join(root, dir, 'package.json');
    if (!existsSync(file)) return;
    const { name } = readJson(file) as { name?: unknown };
    if (typeof name === 'string' && !found.has(name)) found.set(name, dir === '' ? '.' : dir);
  };
  for (const pattern of workspacePatterns(root)) {
    if (pattern.startsWith('!')) continue;
    const clean = pattern.replace(/\\/gu, '/').replace(/\/+$/u, '');
    if (clean.endsWith('/*') || clean.endsWith('/**')) {
      const base = clean.replace(/\/\*\*?$/u, '');
      const dir = path.join(root, base);
      if (!existsSync(dir)) continue;
      for (const entry of readdirSync(dir).sort()) {
        if (statSync(path.join(dir, entry)).isDirectory()) add(`${base}/${entry}`);
      }
    } else if (!clean.includes('*')) add(clean);
  }
  add('');
  return found;
}

/** The directory of each configured package, relative to `root`. Throws for a package the workspace does not have. */
export function packageDirs(
  root: string,
  config: Pick<ReleaseNotesConfig, 'packages'>,
): Map<string, string> {
  const all = workspacePackages(root);
  const dirs = new Map<string, string>();
  for (const name of config.packages) {
    const dir = all.get(name);
    if (dir === undefined)
      throw new Error(`the configured package ${name} is not a workspace package`);
    dirs.set(name, dir);
  }
  return dirs;
}

/** The version each configured package's manifest declares now. */
export function packageVersions(
  root: string,
  config: Pick<ReleaseNotesConfig, 'packages'>,
): Map<string, string> {
  const versions = new Map<string, string>();
  for (const [name, dir] of packageDirs(root, config)) {
    const { version } = readJson(path.join(root, dir, 'package.json')) as { version?: unknown };
    if (typeof version !== 'string') throw new Error(`${name} has no version in its package.json`);
    versions.set(name, version);
  }
  return versions;
}

function readChangesetDir(root: string, sub: string): PendingChangeset[] {
  const dir = path.join(root, '.changeset', sub);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => file.endsWith('.md') && !file.startsWith('.') && !IGNORED.has(file))
    .sort()
    .map((file) => {
      const id = `${sub === '' ? '' : `${sub}/`}${file.slice(0, -3)}`;
      try {
        return { id, ...parseChangesetFile(readFileSync(path.join(dir, file), 'utf8')) };
      } catch (error) {
        throw new Error(
          `.changeset/${id}.md: ${error instanceof Error ? error.message : String(error)}`,
          {
            cause: error,
          },
        );
      }
    });
}

/**
 * The changesets `changeset version` consumes now, by the rule changesets v3
 * applies (`getRelevantChangesets`): every `.changeset/*.md` but the README,
 * and in the release that leaves prerelease mode (`pre.json` mode `exit`) also
 * the ones each candidate consumed, which wait in `.changeset/pre/` until
 * then. In prerelease mode only the new ones count, so each candidate lists
 * what is new in it and the stable version lists everything since pre enter.
 */
export function readPendingChangesets(root: string): PendingChangeset[] {
  const preFile = path.join(root, '.changeset', 'pre.json');
  const preState = existsSync(preFile) ? (readJson(preFile) as { mode?: unknown }) : null;
  const consumed = preState?.mode === 'exit' ? readChangesetDir(root, 'pre') : [];
  return [...consumed, ...readChangesetDir(root, '')];
}

/** The file a changeset was added as: one a candidate consumed was added at the top level. */
export function changesetPath(id: string): string {
  return `.changeset/${id.replace(/^pre\//u, '')}.md`;
}

/** The data file of the repository, checked; an empty one of the configured shape when it does not exist yet. */
export function readReleaseData(
  root: string,
  config: Pick<ReleaseNotesConfig, 'data' | 'shape'>,
): ReleaseData {
  const file = path.join(root, config.data);
  if (!existsSync(file)) return emptyReleaseData(config.shape);
  try {
    return parseReleaseData(readJson(file), config.shape);
  } catch (error) {
    throw new Error(`${config.data}: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
}

interface PrettierApi {
  format(text: string, options: Record<string, unknown>): Promise<string> | string;
  resolveConfig(file: string): Promise<Record<string, unknown> | null>;
}

/**
 * Formats text with the repository's own Prettier and configuration, when it
 * has Prettier installed, so `prettier --check` passes on what the version step
 * commits. Null without it: Prettier is never a dependency of this package.
 */
export async function formatWithRepoPrettier(
  root: string,
  file: string,
  text: string,
): Promise<string | null> {
  let api: PrettierApi;
  try {
    const resolved = createRequire(path.join(root, 'package.json')).resolve('prettier');
    const loaded = (await import(pathToFileURL(resolved).href)) as Partial<PrettierApi> & {
      default?: PrettierApi;
    };
    api =
      typeof loaded.format === 'function'
        ? (loaded as PrettierApi)
        : (loaded.default as PrettierApi);
    if (typeof api.format !== 'function') return null;
  } catch {
    return null;
  }
  const options = (await api.resolveConfig(file)) ?? {};
  return api.format(text, { ...options, filepath: file });
}

/** Writes the data file (through the repository's Prettier) and the root CHANGELOG.md rendered from it. */
export async function writeReleaseData(
  root: string,
  config: ReleaseNotesConfig,
  data: ReleaseData,
): Promise<void> {
  const file = path.join(root, config.data);
  mkdirSync(path.dirname(file), { recursive: true });
  // Prettier gets the data on one line, so it lays the file out by its own
  // rules alone (an object it finds already broken over lines stays broken).
  const formatted = await formatWithRepoPrettier(root, file, JSON.stringify(data));
  writeFileSync(file, formatted ?? `${JSON.stringify(data, null, 2)}\n`);
  const changelog = path.join(root, config.changelog);
  mkdirSync(path.dirname(changelog), { recursive: true });
  writeFileSync(changelog, renderRootChangelog(data, config));
}

/**
 * Points the package changelog sections of a new release at the combined
 * notes, which hold each entry's full text. `fixed`: every package section of
 * the version gets the pointer, and changesets' "No changes in this release."
 * of a package with no change of its own is replaced by one. `independent`:
 * the section of each package the run published gets the pointer. Safe to run
 * twice. Returns the files it changed.
 */
export function pointPackagesToNotes(
  root: string,
  config: ReleaseNotesConfig,
  release:
    | { readonly version: string }
    | {
        readonly runId: string;
        readonly packages: readonly { readonly name: string; readonly version: string }[];
      },
): string[] {
  const dirs = packageDirs(root, config);
  const targets =
    'runId' in release
      ? release.packages.map((pkg) => ({ dir: dirs.get(pkg.name), version: pkg.version }))
      : [...dirs.values()].map((dir) => ({ dir, version: release.version }));
  const changed: string[] = [];
  for (const { dir, version } of targets) {
    if (dir === undefined) continue;
    const file = path.join(root, dir, 'CHANGELOG.md');
    let text: string;
    try {
      text = readFileSync(file, 'utf8').replace(/\r\n/gu, '\n');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    const heading = `## ${version}\n\n`;
    const pointer =
      'runId' in release ? runPointer(release.runId, config) : versionPointer(version, config);
    const empty = `${heading}No changes in this release.`;
    let pointed = text;
    if ('version' in release && text.includes(empty)) {
      pointed = text.replace(empty, `${heading}${emptyVersionPointer(version, config)}`);
    } else if (
      text.includes(heading) &&
      !text.includes(`${heading}${pointer}`) &&
      !text.includes(`${heading}${emptyVersionPointer(version, config)}`)
    ) {
      pointed = text.replace(heading, `${heading}${pointer}\n\n`);
    }
    if (pointed === text) continue;
    writeFileSync(file, pointed);
    changed.push(file);
  }
  return changed;
}

/** Runs git in `root`; the trimmed output, or null when git fails. */
export function git(root: string, args: readonly string[]): string | null {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

/** The newest commit, at or before `ref`, that added the changeset. */
export function addingCommit(root: string, id: string, ref = 'HEAD'): string | null {
  const sha = git(root, [
    'log',
    '--full-history',
    '--diff-filter=A',
    '--format=%H',
    '-1',
    ref,
    '--',
    changesetPath(id),
  ]);
  return sha === null || sha === '' ? null : sha;
}

/** The commit a tag points at, or null when the tag does not exist. */
export function tagCommit(root: string, tag: string): string | null {
  const sha = git(root, ['rev-list', '-n', '1', `refs/tags/${tag}`]);
  return sha === null || sha === '' ? null : sha;
}

/**
 * A token for the GitHub API: GITHUB_TOKEN or GH_TOKEN from the environment,
 * or, when asked (a local run, never in Actions), the gh CLI's login, read
 * through `ghToken` (by default from the gh CLI).
 */
export function githubToken(
  env: Readonly<Record<string, string | undefined>>,
  options: { readonly allowGhCli: boolean; readonly ghToken?: () => string | null },
): string | null {
  const fromEnv = env['GITHUB_TOKEN'] ?? env['GH_TOKEN'];
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  if (!options.allowGhCli) return null;
  const read =
    options.ghToken ??
    ((): string | null => {
      const result = spawnSync('gh', ['auth', 'token'], {
        encoding: 'utf8',
        shell: process.platform === 'win32',
      });
      return result.status === 0 ? result.stdout : null;
    });
  const token = read()?.trim() ?? '';
  return token === '' ? null : token;
}
