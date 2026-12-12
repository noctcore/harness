#!/usr/bin/env node
/**
 * `@noctcore/harness` CLI — the portable Structure-Lock runner. Thin arg
 * parsing + subcommand dispatch over {@link loadChecks} and {@link runChecks};
 * runs under plain Node ≥ 22 with zero runtime dependencies.
 *
 * `runCli` is pure over an injected {@link CliIO}, so the whole dispatch is
 * unit-testable in-process without touching the real filesystem or spawning.
 * The module self-invokes only when executed as the `harness` bin (a
 * symlink-safe entry check), never on import.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { runDiffCli } from './diff/cli.js';
import {
  applyCatalog,
  DEFAULT_CATALOG_BASENAME,
  diffLines,
  renderCatalogBlock,
} from './lint-meta/catalog.js';
import { createNodeCtx } from './lint-meta/ctx.js';
import {
  DEFAULT_REGISTRY_RELATIVE_PATHS,
  defaultImporter,
  LEGACY_REGISTRY_RELATIVE_PATHS,
  loadRegistry,
  type ModuleImporter,
} from './lint-meta/registry.js';
import { exitCodeFor, reportMetaOutcomes, runMetaRules, summaryLineFor } from './lint-meta/run.js';
import type { IMetaRule } from './lint-meta/types.js';
import { type FileReader, loadChecks, MANIFEST_RELATIVE_PATH } from './manifest.js';
import {
  CONFIG_DIR,
  conflictingPathsError,
  LEGACY_CONFIG_DIR,
  legacyPathWarning,
} from './paths.js';
import { emptyPass, fixInstruction, runChecks, type SpawnFn } from './run.js';
import { runVerdictCli, type VerdictIO } from './verdict-cli.js';
import { nodePrecompressDeps } from './web-budget/node.js';
import {
  checkPrecompressed,
  type IPrecompressDeps,
  type IPrecompressOptions,
  precompressDir,
} from './web-budget/precompress.js';

/** The side-effecting surface `runCli` depends on — real or faked in tests. */
export interface CliIO {
  cwd: string;
  read: FileReader;
  spawn: SpawnFn;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  /**
   * Dynamic module import for the `lint-meta` bounded eval — real (`defaultImporter`)
   * or a recording fake in tests. Optional: the `check` path never imports, and
   * `runLintMeta` falls back to {@link defaultImporter} when it is absent.
   */
  importModule?: ModuleImporter;
  /**
   * Write a whole file, creating its directory. Only `catalog` writes; it falls
   * back to {@link writeFileNode} when this is absent.
   */
  write?: (absolutePath: string, content: string) => void;
  /** The file system `precompress` lists, reads and writes; falls back to the real one. */
  precompress?: IPrecompressDeps;
  /**
   * Load the `ci` command's own bundle. Only `ci` loads it, so the network code
   * it holds never reaches `check`, `lint-meta` or `catalog`; falls back to
   * {@link importCiEntry} when this is absent.
   */
  loadCiEntry?: () => Promise<CiEntry>;
  /**
   * Load the `release-notes` command's own bundle, which holds its optional
   * GitHub and npm calls; falls back to {@link importReleaseNotesEntry}.
   */
  loadReleaseNotesEntry?: () => Promise<ReleaseNotesEntry>;
  /** The `verdict` command's own surface (clock, git, input); falls back to the real one. */
  verdict?: Partial<Omit<VerdictIO, 'cwd' | 'stdout' | 'stderr'>>;
}

/** What `cli.ts` needs from the `release-notes` bundle (`release-notes-cli.ts` exports it). */
export interface ReleaseNotesEntry {
  runReleaseNotesCli: (
    argv: readonly string[],
    overrides: Pick<CliIO, 'cwd' | 'stdout' | 'stderr'>,
  ) => Promise<number>;
}

/** What `cli.ts` needs from the `ci` bundle (`ci-cli.ts` exports it). */
export interface CiEntry {
  runCiCli: (
    argv: readonly string[],
    overrides: Pick<CliIO, 'cwd' | 'stdout' | 'stderr'>,
  ) => Promise<number>;
}

/**
 * The `ci` entry, imported by a computed specifier so the bundler leaves it a
 * separate file (`dist/ci-cli.js`) instead of inlining its `fetch` here.
 */
const CI_ENTRY = './ci-cli.js';

/** The real loader for the `ci` command's bundle. */
async function importCiEntry(): Promise<CiEntry> {
  return (await import(CI_ENTRY)) as CiEntry;
}

/**
 * The `release-notes` entry, imported by a computed specifier for the same
 * reason as the `ci` one: its network code stays in its own file
 * (`dist/release-notes-cli.js`).
 */
const RELEASE_NOTES_ENTRY = './release-notes-cli.js';

/** The real loader for the `release-notes` command's bundle. */
async function importReleaseNotesEntry(): Promise<ReleaseNotesEntry> {
  return (await import(RELEASE_NOTES_ENTRY)) as ReleaseNotesEntry;
}

/** The real writer: create the parent directory, then write UTF-8. */
function writeFileNode(absolutePath: string, content: string): void {
  mkdirSync(path.dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, content, 'utf8');
}

const HELP = `@noctcore/harness — portable Structure-Lock runner

Usage:
  harness [check] [options]      Run the checks declared in ${MANIFEST_RELATIVE_PATH}
  harness lint-meta [options]    Run the portable lint-meta rules from the enumerated registry
  harness catalog [options]      Write the registry's rule catalog (Markdown), or --check it
  harness precompress <dir> [options]
                                 Write the .br copies a server's brotli_static sends, or --check them
  harness ci affected-base ...   Decide the base a CI run diffs against (see \`harness ci --help\`)
  harness release-notes <command> ...
                                 Release notes from changesets: version, render, release, check,
                                 backfill, changelog (see \`harness release-notes --help\`)
  harness diff budget [--base <ref>] [--max-lines <n>] [--max-files <n>]
                                 Fail a branch whose diff is over its budget (see \`harness diff --help\`)
  harness diff guard [--base <ref>]
                                 Fail a branch that skips tests, guts assertions, adds suppressions
                                 or edits a protected gate path (see \`harness diff --help\`)
  harness verdict <record|check> ...
                                 Reviewer verdicts pinned to the tree they judged (see \`harness verdict --help\`)

Options:
  --dir <path>        Target directory to operate in (default: current directory)
  --manifest <path>   check only: the manifest to read, relative to --dir
                      (default: ${MANIFEST_RELATIVE_PATH}). An explicitly named
                      manifest that is missing or unparseable reds the build.
  --registry <path>   lint-meta/catalog: the rule registry to load, relative to --dir
                      (default: the first of ${DEFAULT_REGISTRY_RELATIVE_PATHS.join(', ')}
                      that exists). An explicitly named registry that is missing reds the build.
                      A TypeScript registry needs Node >= 22.18 (native type stripping).
                      Both defaults fall back to the old .nightcore/ location, with a
                      warning, when only that file exists (until 1.0), and fail when both do.
  --out <path>        catalog only: the catalog file, relative to --dir
                      (default: ${DEFAULT_CATALOG_BASENAME} beside the registry). Text outside the
                      generated markers is kept.
  --check             catalog: write nothing; exit 1 and print a diff when the
                      committed catalog is stale or missing (the gate mode).
                      precompress: write nothing; exit 1 when a copy is missing, stale
                      or stands for nothing, or when no file is eligible
  --never <path>      precompress only: a path under <dir> that never gets a copy (repeatable)
  --min-length <n>    precompress only: files shorter than n bytes get no copy (default: 20)
  --json              check only: emit the machine-readable result to stdout instead of a summary
  --version           Print the runner version and exit
  --help              Print this help and exit

Exit codes:
  0  every check/rule passed (or nothing is configured to enforce)
  1  a check failed, precompress had nothing to write or its --check found a problem, a rule reported a critical violation or threw, an explicitly named manifest/registry was unusable, a default manifest/registry exists under both .noctcore/ and .nightcore/, the manifest requires a newer runner, or (catalog --check) the catalog is stale
  2  a usage error`;

interface ParsedArgs {
  command: string;
  /** Where the command sits in argv, or -1 when it defaulted to `check`. */
  commandIndex: number;
  dir: string;
  /** check: an explicit manifest path (`--manifest`), else the fixed default. */
  manifest: string | undefined;
  /** lint-meta/catalog: an explicit registry path (`--registry`), else the fixed defaults. */
  registry: string | undefined;
  /** catalog: an explicit output path (`--out`), else beside the registry. */
  out: string | undefined;
  /** catalog: compare instead of write. */
  checkOnly: boolean;
  /** precompress: the arguments after the command, the directory first. */
  positionals: string[];
  /** precompress: every `--never` value. */
  never: string[];
  /** precompress: the raw `--min-length` value. */
  minLength: string | undefined;
  /** The value flags the command line ended on, so they have no value. */
  missingValue: string[];
  json: boolean;
  help: boolean;
  version: boolean;
}

/** Parse argv into a subcommand + flags, resolving `--dir` against `cwd`. */
function parseArgs(argv: string[], cwd: string): ParsedArgs {
  let command = 'check';
  let commandIndex = -1;
  let sawCommand = false;
  let dir = cwd;
  let manifest: string | undefined;
  let registry: string | undefined;
  let out: string | undefined;
  let checkOnly = false;
  const positionals: string[] = [];
  const never: string[] = [];
  let minLength: string | undefined;
  const missingValue: string[] = [];
  let json = false;
  let help = false;
  let version = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--json') {
      json = true;
    } else if (arg === '--check') {
      checkOnly = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--version' || arg === '-v') {
      version = true;
    } else if (arg === '--dir') {
      const next = argv[i + 1];
      if (next !== undefined) {
        dir = next;
        i += 1;
      }
    } else if (arg.startsWith('--dir=')) {
      dir = arg.slice('--dir='.length);
    } else if (arg === '--registry') {
      const next = argv[i + 1];
      if (next !== undefined) {
        registry = next;
        i += 1;
      }
    } else if (arg.startsWith('--registry=')) {
      registry = arg.slice('--registry='.length);
    } else if (arg === '--manifest') {
      const next = argv[i + 1];
      if (next !== undefined) {
        manifest = next;
        i += 1;
      }
    } else if (arg.startsWith('--manifest=')) {
      manifest = arg.slice('--manifest='.length);
    } else if (arg === '--out') {
      const next = argv[i + 1];
      if (next !== undefined) {
        out = next;
        i += 1;
      }
    } else if (arg.startsWith('--out=')) {
      out = arg.slice('--out='.length);
    } else if (arg === '--never') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) missingValue.push(arg);
      else {
        never.push(next);
        i += 1;
      }
    } else if (arg.startsWith('--never=')) {
      never.push(arg.slice('--never='.length));
    } else if (arg === '--min-length') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) missingValue.push(arg);
      else {
        minLength = next;
        i += 1;
      }
    } else if (arg.startsWith('--min-length=')) {
      minLength = arg.slice('--min-length='.length);
    } else if (!arg.startsWith('-') && !sawCommand) {
      command = arg;
      commandIndex = i;
      sawCommand = true;
    } else if (!arg.startsWith('-')) {
      positionals.push(arg);
    }
  }

  return {
    command,
    commandIndex,
    dir: path.resolve(cwd, dir),
    manifest,
    registry,
    out,
    checkOnly,
    positionals,
    never,
    minLength,
    missingValue,
    json,
    help,
    version,
  };
}

/** Read this package's version from its committed `package.json`. */
function readVersion(): string {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const pkg = JSON.parse(raw) as { version?: string };
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** The real Node-backed IO: `node:fs` reads and `node:child_process` spawns. */
export function nodeIO(): CliIO {
  return {
    cwd: process.cwd(),
    read(absolutePath) {
      try {
        return readFileSync(absolutePath, 'utf8');
      } catch {
        return null;
      }
    },
    spawn(program, args, options) {
      const res = spawnSync(program, args, {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        killSignal: 'SIGKILL',
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 16 * 1024 * 1024,
      });
      const err = res.error as NodeJS.ErrnoException | undefined;
      return {
        status: res.status,
        signal: res.signal,
        stdout: res.stdout ?? '',
        stderr: res.stderr ?? '',
        error: err ? { code: err.code, message: err.message } : undefined,
      };
    },
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
    importModule: defaultImporter,
    write: writeFileNode,
  };
}

/** Run the `check` subcommand. Returns the process exit code. */
function runCheck(parsed: ParsedArgs, io: CliIO): number {
  const outcome = loadChecks(parsed.dir, io.read, parsed.manifest, io.stderr);

  if (outcome.kind === 'conflicting-manifests') {
    io.stderr(outcome.message);
    return 1;
  }

  if (outcome.kind === 'unreadable-manifest') {
    // Fail-closed: `--manifest` named a specific file (a portable-lock bundle's
    // committed copy), so a missing/broken one must never look like "nothing to
    // enforce".
    io.stderr(`Cannot read the manifest at ${outcome.path}: ${outcome.reason}.`);
    return 1;
  }

  if (outcome.kind === 'no-config') {
    if (parsed.json) {
      io.stdout(JSON.stringify(emptyPass()));
    } else {
      io.stdout('No structure lock configured — nothing to enforce.');
    }
    return 0;
  }

  if (outcome.kind === 'schema-too-new') {
    const label = Number.isFinite(outcome.found) ? String(outcome.found) : 'an unrecognized value';
    io.stderr(
      `This harness.json declares schemaVersion ${label}, which this ` +
        'runner does not understand. This bundle was authored by a newer ' +
        'Nightcore — upgrade @noctcore/harness.',
    );
    return 1;
  }

  const result = runChecks(outcome.checks, parsed.dir, io.spawn, (check) => {
    // Legibility (§5): echo every command before it runs. In `--json` mode this
    // goes to stderr so stdout stays a single parseable JSON document.
    const line = `→ ${check.name}: ${check.command}`;
    if (parsed.json) io.stderr(line);
    else io.stdout(line);
  });

  if (parsed.json) {
    io.stdout(JSON.stringify(result));
    return result.passed ? 0 : 1;
  }

  for (const check of result.checks) {
    const mark = check.status === 'passed' ? '✓' : '✗';
    const exit = check.exitCode != null ? ` (exit ${check.exitCode})` : '';
    io.stdout(`${mark} ${check.name}${exit}`);
  }

  if (result.passed) {
    const n = result.checks.length;
    io.stdout(`\nStructure lock passed (${n} check${n === 1 ? '' : 's'}).`);
    return 0;
  }

  io.stderr(`\n${fixInstruction(result)}`);
  return 1;
}

/** The first of `rels` (repo-relative) that exists under `dir`, or `undefined`. */
function firstExisting(dir: string, rels: readonly string[], io: CliIO): string | undefined {
  return rels.find((rel) => io.read(path.join(dir, rel)) !== null);
}

/**
 * Resolve the registry to load: the explicit `--registry` (verbatim, even when
 * absent — the caller named it), else the first DEFAULT candidate that exists,
 * else the first LEGACY (`.nightcore/`) candidate that exists, with a deprecation
 * warning. A default AND a legacy registry both present is a conflict (`error`),
 * never a silent pick. When nothing exists, the LAST default candidate is returned
 * so the "nothing to enforce" message names the canonical location.
 */
function resolveRegistryPath(
  parsed: ParsedArgs,
  io: CliIO,
): { path: string; explicit: boolean } | { error: string } {
  if (parsed.registry !== undefined && parsed.registry !== '') {
    return { path: path.resolve(parsed.dir, parsed.registry), explicit: true };
  }
  const current = firstExisting(parsed.dir, DEFAULT_REGISTRY_RELATIVE_PATHS, io);
  const legacy = firstExisting(parsed.dir, LEGACY_REGISTRY_RELATIVE_PATHS, io);
  if (current !== undefined && legacy !== undefined) {
    return { error: conflictingPathsError(current, legacy) };
  }
  if (legacy !== undefined) {
    const target = `${CONFIG_DIR}${legacy.slice(LEGACY_CONFIG_DIR.length)}`;
    io.stderr(legacyPathWarning(legacy, target));
    return { path: path.join(parsed.dir, legacy), explicit: false };
  }
  const rel =
    current ?? DEFAULT_REGISTRY_RELATIVE_PATHS[DEFAULT_REGISTRY_RELATIVE_PATHS.length - 1];
  return { path: rel === undefined ? '' : path.join(parsed.dir, rel), explicit: false };
}

/** A registry resolved and imported, or the exit code the caller must return. */
type RegistryLoad = { exit: number } | { path: string; rules: IMetaRule[] };

/**
 * Resolve, presence-check and BOUNDED-EVAL the registry, shared by `lint-meta`
 * and `catalog`. Presence posture mirrors `check`'s manifest, and splits the same
 * way (#325): an absent DEFAULT registry exits 0 ("nothing to enforce",
 * opt-in-by-presence), but an absent EXPLICIT `--registry` reds the build: a
 * bundle whose check declares a registry path must never pass by virtue of that
 * file missing. A PRESENT-but-broken registry (import throws, or no `META_RULES`
 * array) always reds the build. Only the ONE resolved registry file is imported;
 * a stray `.js` beside it is never loaded.
 */
async function loadRegistryFor(parsed: ParsedArgs, io: CliIO): Promise<RegistryLoad> {
  const resolved = resolveRegistryPath(parsed, io);
  if ('error' in resolved) {
    io.stderr(resolved.error);
    return { exit: 1 };
  }
  const { path: registryPath, explicit } = resolved;

  // Presence check via a plain read (no import): an absent registry opts out —
  // unless it was named explicitly, which is fail-closed.
  if (io.read(registryPath) === null) {
    if (explicit) {
      io.stderr(
        `No lint-meta registry at ${registryPath} — this run was pointed at it with ` +
          '--registry, so there is nothing to enforce and that is an error, not a pass. ' +
          '(Re-export the portable lock, or fix the --registry path.)',
      );
      return { exit: 1 };
    }
    io.stdout(
      `No lint-meta registry at ${registryPath} — nothing to enforce. ` +
        '(Point --registry at your rule registry, or commit one at ' +
        `${DEFAULT_REGISTRY_RELATIVE_PATHS[0]}.)`,
    );
    return { exit: 0 };
  }

  const loaded = await loadRegistry(registryPath, io.importModule ?? defaultImporter);
  if (loaded.error !== undefined) {
    io.stderr(`Failed to load the lint-meta registry at ${registryPath}: ${loaded.error}`);
    return { exit: 1 };
  }
  return { path: registryPath, rules: loaded.rules };
}

/**
 * Run the `lint-meta` subcommand: load the enumerated rule registry (see
 * {@link loadRegistryFor}) and run its rules against a real Node ctx rooted at
 * the target dir.
 */
async function runLintMeta(parsed: ParsedArgs, io: CliIO): Promise<number> {
  const registry = await loadRegistryFor(parsed, io);
  if ('exit' in registry) return registry.exit;

  const n = registry.rules.length;
  io.stdout(`lint-meta: running ${n} rule${n === 1 ? '' : 's'} from ${registry.path}`);

  const ctx = createNodeCtx(parsed.dir);
  // Legibility (§5): echo every rule before it runs.
  const outcomes = await runMetaRules(registry.rules, ctx, (rule) => io.stdout(`→ ${rule.id}`));
  const report = reportMetaOutcomes(outcomes);

  for (const line of report.lines) io.stderr(line);
  const summary = summaryLineFor(report);
  if (summary !== null) (report.threwCount > 0 ? io.stderr : io.stdout)(summary);

  return exitCodeFor(report);
}

/** A repo-relative, forward-slash path: the same label on every OS and machine. */
function repoLabel(dir: string, absolutePath: string): string {
  return path.relative(dir, absolutePath).split(path.sep).join('/');
}

/**
 * Run the `catalog` subcommand (#278): render the loaded registry's rule catalog
 * into `--out` (default: `RULES.md` beside the registry). With `--check` nothing
 * is written: a stale or missing catalog exits 1 with a line diff, which is the
 * mode a gate runs. Rules are only imported, never run.
 */
async function runCatalog(parsed: ParsedArgs, io: CliIO): Promise<number> {
  const registry = await loadRegistryFor(parsed, io);
  if ('exit' in registry) return registry.exit;

  const outPath =
    parsed.out !== undefined && parsed.out !== ''
      ? path.resolve(parsed.dir, parsed.out)
      : path.join(path.dirname(registry.path), DEFAULT_CATALOG_BASENAME);
  const block = renderCatalogBlock(registry.rules, repoLabel(parsed.dir, registry.path));
  const committed = io.read(outPath);
  const expected = applyCatalog(committed, block);

  if (parsed.checkOnly) {
    if (committed === expected) {
      io.stdout(`catalog: ${outPath} is up to date.`);
      return 0;
    }
    if (committed === null) {
      io.stderr(`catalog: ${outPath} does not exist. Run \`harness catalog\` to generate it.`);
      return 1;
    }
    io.stderr(`catalog: ${outPath} is out of date. Run \`harness catalog\` to regenerate it.`);
    io.stderr('--- committed');
    io.stderr('+++ generated');
    for (const line of diffLines(committed, expected)) io.stderr(line);
    return 1;
  }

  if (committed === expected) {
    io.stdout(`catalog: ${outPath} is already up to date.`);
    return 0;
  }
  (io.write ?? writeFileNode)(outPath, expected);
  const n = registry.rules.length;
  io.stdout(`catalog: wrote ${n} rule${n === 1 ? '' : 's'} to ${outPath}`);
  return 0;
}

/** The precompress options the flags name, or the usage error they break. */
function precompressOptions(parsed: ParsedArgs): IPrecompressOptions | string {
  if (parsed.minLength === undefined) return { never: parsed.never };
  if (!/^\d+$/u.test(parsed.minLength)) {
    return `--min-length ${parsed.minLength} is not a whole number of bytes`;
  }
  return { never: parsed.never, minLength: Number(parsed.minLength) };
}

/**
 * Run the `precompress` subcommand: write the `.br` copies a server's
 * `brotli_static` sends under the directory (`precompressDir`), or with
 * `--check` write nothing and report every copy that is missing, stale or
 * stands for nothing. Nothing eligible exits 1 either way: a build with no
 * compressible file is not the build it was meant to be. Usage errors exit 2.
 */
function runPrecompress(parsed: ParsedArgs, io: CliIO): number {
  const [target, ...extra] = parsed.positionals;
  const usage = 'usage: harness precompress <dir> [--never <path>...] [--min-length <n>] [--check]';
  if (target === undefined || extra.length > 0 || parsed.missingValue.length > 0) {
    if (parsed.missingValue.length > 0) {
      io.stderr(`precompress: ${parsed.missingValue.join(', ')} needs a value`);
    }
    io.stderr(usage);
    return 2;
  }
  const options = precompressOptions(parsed);
  if (typeof options === 'string') {
    io.stderr(`precompress: ${options}`);
    return 2;
  }
  const dir = path.resolve(parsed.dir, target);
  const deps = io.precompress ?? nodePrecompressDeps;
  try {
    deps.listFiles(dir);
  } catch {
    io.stderr(`precompress: ${dir} is not a directory`);
    return 1;
  }

  if (parsed.checkOnly) {
    const report = checkPrecompressed(dir, deps, options);
    for (const line of report.lines) io.stdout(`precompress: ${line}`);
    for (const problem of report.problems) io.stderr(`precompress: ${problem}`);
    return report.problems.length === 0 ? 0 : 1;
  }

  const run = precompressDir(dir, deps, options);
  if (run.written.length === 0) {
    io.stderr(`precompress: nothing to compress under ${dir}`);
    return 1;
  }
  const removed = run.removed.length > 0 ? ` (removed ${run.removed.length} that were there)` : '';
  io.stdout(`precompress: wrote ${run.written.length} .br files under ${dir}${removed}`);
  return 0;
}

/**
 * Run `harness ci ...` from its own bundle, with every argument but the `ci`
 * token. Output goes through this CLI's IO; the env, git and network are the
 * entry's real ones.
 */
async function runCi(argv: string[], commandIndex: number, io: CliIO): Promise<number> {
  const entry = await (io.loadCiEntry ?? importCiEntry)();
  const rest = argv.filter((_, i) => i !== commandIndex);
  return entry.runCiCli(rest, { cwd: io.cwd, stdout: io.stdout, stderr: io.stderr });
}

/**
 * Run `harness release-notes ...` from its own bundle, with every argument but
 * the `release-notes` token.
 */
async function runReleaseNotes(argv: string[], commandIndex: number, io: CliIO): Promise<number> {
  const entry = await (io.loadReleaseNotesEntry ?? importReleaseNotesEntry)();
  const rest = argv.filter((_, i) => i !== commandIndex);
  return entry.runReleaseNotesCli(rest, { cwd: io.cwd, stdout: io.stdout, stderr: io.stderr });
}

/**
 * Parse argv and dispatch. Returns the process exit code (never exits). The
 * `check` path stays synchronous (`number`); the `lint-meta` and `catalog` paths
 * are async (bounded dynamic import), so the return type is `number | Promise<number>` and
 * the bin entry awaits it.
 */
export function runCli(argv: string[], io: CliIO = nodeIO()): number | Promise<number> {
  const parsed = parseArgs(argv, io.cwd);

  // `ci` has its own flags and help, so it takes argv before the shared parse acts on it.
  if (parsed.command === 'ci') return runCi(argv, parsed.commandIndex, io);
  if (parsed.command === 'release-notes') return runReleaseNotes(argv, parsed.commandIndex, io);
  if (parsed.command === 'diff') {
    return runDiffCli(
      argv.filter((_, i) => i !== parsed.commandIndex),
      io,
    );
  }
  if (parsed.command === 'verdict') {
    const before = argv.slice(0, parsed.commandIndex);
    if (before.some((a) => a === '--dir' || a.startsWith('--dir='))) {
      io.stderr(
        'verdict: --dir before the command is not the repository. Use `harness verdict ... --repo <path>` for the repository and `--dir <path>` after `verdict` for the verdict directory.',
      );
      return 2;
    }
    const rest = argv.filter((_, i) => i !== parsed.commandIndex);
    return runVerdictCli(rest, {
      ...io.verdict,
      cwd: io.cwd,
      stdout: io.stdout,
      stderr: io.stderr,
    });
  }
  if (parsed.help) {
    io.stdout(HELP);
    return 0;
  }
  if (parsed.version) {
    io.stdout(readVersion());
    return 0;
  }
  if (parsed.command === 'check') return runCheck(parsed, io);
  if (parsed.command === 'lint-meta') return runLintMeta(parsed, io);
  if (parsed.command === 'catalog') return runCatalog(parsed, io);
  if (parsed.command === 'precompress') return runPrecompress(parsed, io);
  io.stderr(`Unknown command: ${parsed.command}. Run \`harness --help\`.`);
  return 2;
}

/**
 * Whether this module is the process entry (the `harness` bin), resolving
 * symlinks on both sides so an `npx`/`node_modules/.bin` shim still matches.
 * False on import (keeps `runCli` unit-testable).
 */
function isMainModule(): boolean {
  try {
    const entry = process.argv[1];
    if (entry === undefined) return false;
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  // `runCli` is sync for `check`/`--help`/`--version` and async for `lint-meta`
  // (bounded dynamic import); normalize both to a resolved exit code.
  void Promise.resolve(runCli(process.argv.slice(2))).then((code) => {
    process.exit(code);
  });
}
