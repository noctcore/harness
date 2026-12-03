/*
 * `harness release-notes`: release notes from changesets, for a `fixed` group
 * (one GitHub release per version) or `independent` packages (one GitHub
 * release per publish run), configured by `.noctcore/release-notes.json`.
 *
 *   harness release-notes version      the version step: reads the pending changesets and their
 *                                      PRs, runs `changeset version`, then records the release in
 *                                      the data file and rewrites the root changelog
 *   harness release-notes render [name] [--out <file>]
 *                                      prints a release body (default: the newest)
 *   harness release-notes release [--recover]
 *                                      the release workflow's step after a publish: creates the
 *                                      one GitHub release unless it exists
 *   harness release-notes check        the format check of pending changesets
 *   harness release-notes backfill [--from <version>] [--offline]
 *                                      rebuilds the data file from the changesets in git history
 *   harness release-notes changelog [--check]
 *                                      rewrites the root changelog from the data file, or checks it
 *
 * This module is its own bundle (`dist/release-notes-cli.js`). `cli.ts` loads
 * it with a dynamic import only for `release-notes`, so with the `ci` entry it
 * is the only built file that may make a network call: the optional GitHub
 * lookups and the npm question of a recovery run (`release-notes/github.ts`).
 * `render`, `check` and `changelog` make none.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { loadReleaseNotesConfig, RELEASE_NOTES_CONFIG } from './release-notes/config.js';
import {
  buildEntries,
  compareRunIds,
  findRelease,
  isIndependent,
  nextRunId,
  upsertRun,
  upsertVersion,
} from './release-notes/data.js';
import { changesetProblems } from './release-notes/entries.js';
import { parseChangesetFile } from './release-notes/front-matter.js';
import { type FetchLike, githubApi, onNpm } from './release-notes/github.js';
import { type GitHubApi, resolveOrigins } from './release-notes/origins.js';
import {
  decideRecovery,
  existingReleaseProblem,
  parsePublishedPackages,
  releaseArgs,
  releaseTarget,
} from './release-notes/release.js';
import { renderRootChangelog, renderRunNotes, renderVersionNotes } from './release-notes/render.js';
import {
  addingCommit,
  git,
  githubToken,
  packageDirs,
  packageVersions,
  pointPackagesToNotes,
  readPendingChangesets,
  readReleaseData,
  tagCommit,
  writeReleaseData,
} from './release-notes/repo.js';
import type {
  PendingChangeset,
  PublishedPackage,
  ReleaseData,
  ReleaseNotesConfig,
  RunRecord,
  VersionRecord,
} from './release-notes/types.js';
import { compareVersions } from './release-notes/versions.js';

export interface SpawnResult {
  readonly status: number | null;
  readonly stdout: string;
}

/** The side-effecting surface of the command, real or faked in tests. */
export interface ReleaseNotesIO {
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  /** Runs a program; `capture` returns its stdout, otherwise it inherits the terminal. */
  spawn: (
    command: string,
    args: readonly string[],
    options: {
      readonly cwd: string;
      readonly env?: Readonly<Record<string, string | undefined>>;
      readonly capture?: boolean;
    },
  ) => SpawnResult;
  /** The network, for the GitHub lookups and the npm question. */
  fetch?: FetchLike;
  /** The GitHub API, when a test hands in a fake; otherwise built from the token. */
  github?: GitHubApi | null;
  /** The clock; the date a release is recorded under is its UTC day. */
  now: () => Date;
}

const USAGE = `Usage:
  harness release-notes version
  harness release-notes render [<version or run>] [--out <file>]
  harness release-notes release [--recover]
  harness release-notes check
  harness release-notes backfill [--from <version>] [--offline]
  harness release-notes changelog [--check]

Options:
  --dir <path>      the repository root (default: the current directory)
  --config <path>   the configuration, relative to --dir (default: ${RELEASE_NOTES_CONFIG})

Exit codes: 0 done, 1 failed, 2 a usage error. See the release notes guide on the docs site.`;

function nodeSpawn(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly capture?: boolean;
  },
): SpawnResult {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env as NodeJS.ProcessEnv | undefined,
    encoding: 'utf8',
    stdio: options.capture === true ? ['ignore', 'pipe', 'inherit'] : 'inherit',
  });
  return { status: result.status, stdout: result.stdout ?? '' };
}

function nodeIO(): ReleaseNotesIO {
  return {
    cwd: process.cwd(),
    env: process.env,
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
    spawn: nodeSpawn,
    now: () => new Date(),
  };
}

class Failure extends Error {}

function fail(message: string): never {
  throw new Failure(message);
}

interface Parsed {
  readonly command: string | undefined;
  readonly positionals: readonly string[];
  readonly flags: ReadonlySet<string>;
  readonly values: ReadonlyMap<string, string>;
}

const VALUE_FLAGS = new Set(['--dir', '--config', '--out', '--from']);
const BOOLEAN_FLAGS = new Set(['--recover', '--check', '--offline', '--help', '-h']);

function parseArgs(argv: readonly string[]): Parsed | string {
  const positionals: string[] = [];
  const flags = new Set<string>();
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    const [name, inline] =
      arg.startsWith('--') && arg.includes('=')
        ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]
        : [arg, undefined];
    if (VALUE_FLAGS.has(name)) {
      const value = inline ?? argv[index + 1];
      if (value === undefined || value === '' || (inline === undefined && value.startsWith('--')))
        return `${name} needs a value`;
      values.set(name, value);
      if (inline === undefined) index += 1;
    } else if (BOOLEAN_FLAGS.has(arg)) flags.add(arg);
    else if (arg.startsWith('-')) return `unknown option ${arg}`;
    else positionals.push(arg);
  }
  const [command, ...rest] = positionals;
  return { command, positionals: rest, flags, values };
}

interface Context {
  readonly io: ReleaseNotesIO;
  readonly root: string;
  readonly config: ReleaseNotesConfig;
  readonly args: Parsed;
}

function warn(io: ReleaseNotesIO, message: string): void {
  io.stderr(`release-notes: ${message}`);
}

function today(io: ReleaseNotesIO): string {
  return io.now().toISOString().slice(0, 10);
}

/** The GitHub API, or null without a token. A local run may use the gh CLI's login; Actions never does. */
function githubFor(context: Context, allowGhCli: boolean): GitHubApi | null {
  if (context.io.github !== undefined) return context.io.github;
  const token = githubToken(context.io.env, {
    allowGhCli,
    ghToken: () => {
      const result = context.io.spawn('gh', ['auth', 'token'], {
        cwd: context.root,
        env: context.io.env,
        capture: true,
      });
      return result.status === 0 ? result.stdout : null;
    },
  });
  if (token === null) return null;
  const repo = context.io.env['GITHUB_REPOSITORY'] ?? context.config.repo;
  return githubApi({ token, repo, fetch: context.io.fetch });
}

function notesOf(record: VersionRecord | RunRecord, config: ReleaseNotesConfig): string {
  return 'id' in record ? renderRunNotes(record, config) : renderVersionNotes(record, config);
}

/** The installed changesets CLI of the repository, run with this runtime. */
function changesetCommand(root: string): [string, string[]] {
  let manifestPath: string;
  try {
    manifestPath = createRequire(path.join(root, 'package.json')).resolve(
      '@changesets/cli/package.json',
    );
  } catch {
    return fail('the version step needs @changesets/cli installed in the repository');
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    bin?: string | Record<string, string>;
  };
  const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.['changeset'];
  if (bin === undefined) fail('@changesets/cli has no changeset bin');
  return [process.execPath, [path.join(path.dirname(manifestPath), bin), 'version']];
}

async function version(context: Context): Promise<void> {
  const { io, root, config } = context;
  const pending = readPendingChangesets(root);
  if (pending.length === 0) {
    // `changeset version` itself exits 1 with nothing to consume.
    io.stdout('release-notes: no pending changesets, so the notes are unchanged');
    return;
  }
  const before = packageVersions(root, config);
  const origins = await resolveOrigins(
    pending.map((changeset) => changeset.id),
    {
      addingCommit: (id) => addingCommit(root, id),
      github: githubFor(context, io.env['GITHUB_ACTIONS'] !== 'true'),
      warn: (message) => warn(io, message),
    },
  );

  const scratch = mkdtempSync(path.join(tmpdir(), 'release-notes-'));
  const meta = path.join(scratch, 'origins.json');
  writeFileSync(meta, JSON.stringify(origins));
  try {
    const [command, args] = changesetCommand(root);
    const result = io.spawn(command, args, {
      cwd: root,
      env: { ...io.env, RELEASE_NOTES_META: meta },
    });
    if (result.status !== 0) fail(`changeset version exited with ${result.status ?? 'a signal'}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  const after = packageVersions(root, config);
  const data = readReleaseData(root, config);
  const entries = buildEntries(pending, origins, { site: config.site });
  const date = today(io);
  let record: VersionRecord | RunRecord;
  let next: ReleaseData;

  if (isIndependent(data)) {
    const packages: PublishedPackage[] = config.packages
      .filter((name) => after.get(name) !== before.get(name))
      .map((name) => ({ name, version: after.get(name) ?? '' }));
    if (packages.length === 0) {
      io.stdout('release-notes: no package version changed, so the notes are unchanged');
      return;
    }
    record = { id: nextRunId(data.runs, date), date, packages, entries };
    next = upsertRun(data, record);
    await writeReleaseData(root, config, next);
    pointPackagesToNotes(root, config, { runId: record.id, packages });
    io.stdout(
      `release-notes: added the run ${record.id} to ${config.data} and ${config.changelog}\n`,
    );
  } else {
    const primary = config.packages[0] ?? '';
    const target = after.get(primary) ?? '';
    if (target === before.get(primary)) {
      io.stdout(`release-notes: the version stays ${target}, so the notes are unchanged`);
      return;
    }
    record = { version: target, date, entries };
    next = upsertVersion(data, record);
    await writeReleaseData(root, config, next);
    pointPackagesToNotes(root, config, { version: target });
    io.stdout(`release-notes: added ${target} to ${config.data} and ${config.changelog}\n`);
  }
  io.stdout(notesOf(record, config));
}

function newestName(context: Context, data: ReleaseData): string {
  if (isIndependent(data)) return data.runs[0]?.id ?? fail(`${context.config.data} has no run yet`);
  return packageVersions(context.root, context.config).get(context.config.packages[0] ?? '') ?? '';
}

function render(context: Context): void {
  const data = readReleaseData(context.root, context.config);
  const name = context.args.positionals[0] ?? newestName(context, data);
  const record = findRelease(data, name) ?? fail(`${context.config.data} has no release ${name}`);
  const notes = notesOf(record, context.config);
  const out = context.args.values.get('--out');
  if (out === undefined) context.io.stdout(notes.trimEnd());
  else writeFileSync(path.resolve(context.io.cwd, out), notes);
}

function gh(context: Context, args: readonly string[], capture = true): SpawnResult {
  return context.io.spawn('gh', args, { cwd: context.root, env: context.io.env, capture });
}

async function release(context: Context): Promise<void> {
  const { io, root, config, args } = context;
  const explicit = args.flags.has('--recover');
  const recover = explicit || io.env['RELEASE_RECOVER'] === 'true';
  const published = recover ? null : parsePublishedPackages(io.env['PUBLISHED_PACKAGES'] ?? '');
  if (!recover && published === null) {
    fail(
      `PUBLISHED_PACKAGES is not the publish step's list of packages: ${io.env['PUBLISHED_PACKAGES'] ?? 'unset'}`,
    );
  }
  const data = readReleaseData(root, config);
  const primaryVersion = packageVersions(root, config).get(config.packages[0] ?? '') ?? '';
  const result = releaseTarget({ config, data, version: primaryVersion, published });
  if (!result.ok) fail(result.message);
  const { target } = result;

  const existing = gh(context, ['release', 'view', target.tag, '--json', 'tagName,name,body']);
  if (existing.status === 0) {
    let fields: { name?: unknown; body?: unknown } = {};
    try {
      fields = JSON.parse(existing.stdout) as { name?: unknown; body?: unknown };
    } catch {
      // An unreadable answer compares as an empty release, so it fails below.
    }
    const problem = existingReleaseProblem(fields, target.tag, notesOf(target.record, config));
    if (problem !== null) {
      fail(
        `a release tagged ${target.tag} exists but does not cover this release (${problem}); check it on GitHub before running the step again`,
      );
    }
    io.stdout(`release-notes: the release ${target.tag} exists, nothing to do`);
    return;
  }

  let commit = io.env['GITHUB_SHA'] ?? git(root, ['rev-parse', 'HEAD']);
  if (recover) {
    // A release made in the old per-package format already covers this publish.
    const old = target.packageTags.find(
      (tag) => gh(context, ['release', 'view', tag, '--json', 'tagName']).status === 0,
    );
    if (old !== undefined) {
      io.stdout(
        `release-notes: ${target.tag} was released as ${old} before this format; nothing to recover`,
      );
      return;
    }
    const decision = await decideRecovery({
      name: target.tag,
      tags: target.packageTags,
      tagCommits: target.packageTags.map((tag) => tagCommit(root, tag)),
      explicit,
      onNpm: async () => {
        const answers = await Promise.all(
          target.packages.map((pkg) => onNpm(pkg.name, pkg.version, { fetch: io.fetch })),
        );
        if (answers.includes(true)) return true;
        return answers.includes(null) ? null : false;
      },
    });
    if (decision.action !== 'create') {
      if (decision.action === 'fail') fail(decision.message);
      io.stdout(`release-notes: ${decision.message}`);
      return;
    }
    commit = decision.commit;
  }
  if (commit === null || commit === '') fail('cannot tell which commit to tag');

  const scratch = mkdtempSync(path.join(tmpdir(), 'release-notes-'));
  const notesFile = path.join(scratch, 'notes.md');
  try {
    writeFileSync(notesFile, notesOf(target.record, config));
    const created = gh(
      context,
      releaseArgs({ tag: target.tag, commit, notesFile, prerelease: target.prerelease }),
      false,
    );
    if (created.status !== 0)
      fail(`gh release create ${target.tag} exited with ${created.status ?? 'a signal'}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  io.stdout(`release-notes: created the release ${target.tag}`);
}

function check(context: Context): void {
  const { io, root, config } = context;
  const problems: string[] = [];
  const pending: PendingChangeset[] = [];
  try {
    packageDirs(root, config);
  } catch (error) {
    problems.push(
      `${context.args.values.get('--config') ?? RELEASE_NOTES_CONFIG}: ${(error as Error).message}`,
    );
  }
  try {
    pending.push(...readPendingChangesets(root));
  } catch (error) {
    problems.push((error as Error).message);
  }
  for (const changeset of pending) {
    for (const problem of changesetProblems(changeset, config))
      problems.push(`.changeset/${changeset.id}.md: ${problem}`);
  }
  try {
    readReleaseData(root, config);
  } catch (error) {
    problems.push((error as Error).message);
  }
  if (problems.length > 0) {
    fail(
      `changeset format check failed (see the entry format in the release notes guide):\n${problems.map((p) => `  - ${p}`).join('\n')}`,
    );
  }
  io.stdout(`changesets ok: ${pending.length} pending`);
}

/**
 * The Version Packages commits that consumed changesets, oldest first.
 * `--full-history` keeps the commits that history simplification would hide
 * when a release sits on a branch that was merged back.
 */
function versionCommits(root: string): string[] {
  return (
    git(root, [
      'log',
      '--full-history',
      '--diff-filter=D',
      '--format=%H %s',
      '--',
      '.changeset/*.md',
    ]) ?? ''
  )
    .split('\n')
    .filter((line) => /^[0-9a-f]+ Version Packages(?: \(#\d+\))?$/u.test(line))
    .map((line) => line.split(' ')[0] ?? '')
    .reverse();
}

function versionAt(root: string, ref: string, dir: string): string | null {
  const text = git(root, ['show', `${ref}:${dir === '.' ? '' : `${dir}/`}package.json`]);
  if (text === null) return null;
  const { version } = JSON.parse(text) as { version?: unknown };
  return typeof version === 'string' ? version : null;
}

async function backfill(context: Context): Promise<void> {
  const { io, root, config, args } = context;
  const offline = args.flags.has('--offline');
  const github = offline ? null : githubFor(context, true);
  if (!offline && github === null) {
    fail(
      'backfill needs the GitHub API for PR links and release dates: run `gh auth login`, set GITHUB_TOKEN, or pass --offline',
    );
  }
  const from = args.values.get('--from');
  const dirs = packageDirs(root, config);
  let data = readReleaseData(root, config);
  const runs: RunRecord[] = [];

  for (const commit of versionCommits(root)) {
    const parent = `${commit}^`;
    const files = (
      git(root, [
        'show',
        '--name-only',
        '--format=',
        '--diff-filter=D',
        commit,
        '--',
        '.changeset/*.md',
      ]) ?? ''
    )
      .split('\n')
      .filter((file) => file !== '' && !file.endsWith('/README.md'))
      .sort();
    const changesets: PendingChangeset[] = files.map((file) => ({
      id: file.replace(/^\.changeset\//u, '').replace(/\.md$/u, ''),
      ...parseChangesetFile(git(root, ['show', `${parent}:${file}`]) ?? ''),
    }));
    const changed = config.packages
      .map((name) => ({
        name,
        before: versionAt(root, parent, dirs.get(name) ?? ''),
        version: versionAt(root, commit, dirs.get(name) ?? ''),
      }))
      .filter(
        (pkg): pkg is { name: string; before: string | null; version: string } =>
          pkg.version !== null && pkg.version !== pkg.before,
      );
    if (changed.length === 0) continue;
    const primary = changed.find((pkg) => pkg.name === config.packages[0]) ?? changed[0];
    if (primary === undefined) continue;
    if (!isIndependent(data) && from !== undefined && compareVersions(primary.version, from) < 0)
      continue;

    const origins = await resolveOrigins(
      changesets.map((changeset) => changeset.id),
      {
        addingCommit: (id) => addingCommit(root, id, parent),
        github,
        warn: (message) => warn(io, message),
      },
    );
    const published =
      github === null
        ? null
        : await github.releaseDate(`${primary.name}@${primary.version}`).catch(() => null);
    const date = (published ?? git(root, ['show', '-s', '--format=%cI', commit]) ?? '').slice(
      0,
      10,
    );
    if (published === null)
      warn(
        io,
        `no GitHub release ${primary.name}@${primary.version}: dated by its commit, ${date}`,
      );
    const entries = buildEntries(changesets, origins, { site: config.site });

    if (isIndependent(data)) {
      const id = nextRunId(runs, new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10));
      runs.push({
        id,
        date,
        packages: changed.map(({ name, version: v }) => ({ name, version: v })),
        entries,
      });
    } else {
      data = upsertVersion(data, { version: primary.version, date, entries });
    }
    io.stdout(
      `release-notes: ${changed.map((pkg) => `${pkg.name}@${pkg.version}`).join(', ')}: ${changesets.length} changesets`,
    );
  }

  if (isIndependent(data)) {
    for (const run of runs.sort((a, b) => compareRunIds(a.id, b.id))) data = upsertRun(data, run);
  }
  await writeReleaseData(root, config, data);
}

function changelog(context: Context): void {
  const { io, root, config, args } = context;
  const expected = renderRootChangelog(readReleaseData(root, config), config);
  const file = path.join(root, config.changelog);
  if (!args.flags.has('--check')) {
    writeFileSync(file, expected);
    io.stdout(`release-notes: wrote ${config.changelog}`);
    return;
  }
  let actual: string;
  try {
    actual = readFileSync(file, 'utf8').replace(/\r\n/gu, '\n');
  } catch {
    actual = '';
  }
  if (actual !== expected)
    fail(
      `${config.changelog} does not match ${config.data}; run \`harness release-notes changelog\``,
    );
  io.stdout(`release-notes: ${config.changelog} matches ${config.data}`);
}

const COMMANDS: Readonly<Record<string, (context: Context) => void | Promise<void>>> = {
  version,
  render,
  release,
  check,
  backfill,
  changelog,
};

/**
 * Runs `harness release-notes ...` with every argument after `release-notes`.
 * Returns the exit code; never exits.
 */
export async function runReleaseNotesCli(
  argv: readonly string[],
  overrides: Partial<ReleaseNotesIO> = {},
): Promise<number> {
  const io: ReleaseNotesIO = { ...nodeIO(), ...overrides };
  const args = parseArgs(argv);
  if (typeof args === 'string') {
    io.stderr(`release-notes: ${args}`);
    io.stderr(USAGE);
    return 2;
  }
  if (args.flags.has('--help') || args.flags.has('-h')) {
    io.stdout(USAGE);
    return 0;
  }
  const run = args.command === undefined ? undefined : COMMANDS[args.command];
  if (run === undefined) {
    io.stderr(
      `release-notes: unknown command "${args.command ?? ''}"; use version, render, release, check, backfill or changelog`,
    );
    io.stderr(USAGE);
    return 2;
  }
  const root = path.resolve(io.cwd, args.values.get('--dir') ?? '.');
  try {
    const config = loadReleaseNotesConfig(
      root,
      args.values.get('--config') ?? RELEASE_NOTES_CONFIG,
    );
    await run({ io, root, config, args });
    return 0;
  } catch (error) {
    io.stderr(
      `release-notes: ${error instanceof Failure || error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}
