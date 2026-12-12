import { spawnSync } from 'node:child_process';

/*
 * The git questions the diff commands ask, run in `cwd`. Every call goes through an
 * argv array (never a shell string) and puts `--end-of-options` before the base ref,
 * which is user input, so a ref that looks like a flag is read as a revision and fails.
 * Pure parsing lives in `numstat.ts` and `lines.ts`; this file is the I/O.
 */

/** The result of one git call: its stdout, or why it could not answer. */
export type GitOutput = { readonly ok: true; readonly stdout: string } | GitFailure;

/** A git call that could not answer. */
export interface GitFailure {
  readonly ok: false;
  readonly reason: string;
}

/** Runs git with `args` in `cwd`. Real or faked in tests. */
export type GitRunner = (args: readonly string[], cwd: string) => GitOutput;

/** The real runner: `spawnSync('git', args)`, with a large output buffer for a big diff. */
export const nodeGit: GitRunner = (args, cwd) => {
  const result = spawnSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error !== undefined) {
    return { ok: false, reason: `git could not run: ${result.error.message}` };
  }
  if (result.status !== 0) {
    const detail = result.stderr.trim();
    return {
      ok: false,
      reason: `git ${args.find((arg) => !arg.startsWith('-') && !arg.includes('=')) ?? ''} failed${detail === '' ? '' : `: ${detail}`}`,
    };
  }
  return { ok: true, stdout: result.stdout };
};

/** The range a diff command measures: `mergeBase..head`. */
export interface DiffRange {
  readonly base: string;
  readonly mergeBase: string;
  readonly head: string;
}

/** The oldest git that has `--attr-source`, which the readers need (see {@link diffArgs}). */
const MIN_GIT = { major: 2, minor: 40 } as const;

/** Whether `git --version` output is at least {@link MIN_GIT}; null when unreadable. */
function gitVersionProblem(run: GitRunner, cwd: string): string | null {
  const version = run(['--version'], cwd);
  if (!version.ok) return `cannot read the git version: ${version.reason}`;
  const match = /(\d+)\.(\d+)/u.exec(version.stdout);
  if (match === null) {
    return `cannot read the git version from ${JSON.stringify(version.stdout.trim())}; diff commands need git ${MIN_GIT.major}.${MIN_GIT.minor} or newer`;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major > MIN_GIT.major || (major === MIN_GIT.major && minor >= MIN_GIT.minor)) return null;
  return `diff commands need git ${MIN_GIT.major}.${MIN_GIT.minor} or newer (for --attr-source); this is git ${major}.${minor}`;
}

/**
 * Resolve `git merge-base <base> HEAD` and HEAD itself. A bad ref, no common ancestor
 * (or a shallow clone that lacks it), a repo with no commit and a git too old for
 * `--attr-source` are all a failure the caller reports as `blocked`, never a pass.
 */
export function resolveRange(
  base: string,
  cwd: string,
  run: GitRunner = nodeGit,
): DiffRange | GitFailure {
  const tooOld = gitVersionProblem(run, cwd);
  if (tooOld !== null) return { ok: false, reason: tooOld };
  const head = run(['rev-parse', '--verify', 'HEAD'], cwd);
  if (!head.ok) return { ok: false, reason: `cannot resolve HEAD: ${head.reason}` };
  const mergeBase = run(['merge-base', '--end-of-options', base, 'HEAD'], cwd);
  if (!mergeBase.ok) {
    return {
      ok: false,
      reason: `no merge base between ${base} and HEAD (is the ref fetched, and the history deep enough?): ${mergeBase.reason}`,
    };
  }
  const mergeBaseSha = mergeBase.stdout.trim();
  if (mergeBaseSha === '') {
    return { ok: false, reason: `git found no merge base between ${base} and HEAD` };
  }
  return { base, mergeBase: mergeBaseSha, head: head.stdout.trim() };
}

/**
 * The full argv of a `git diff` over `range`. The branch under measure must not decide
 * how it is measured, so:
 *  - `--attr-source=<mergeBase>` reads `.gitattributes` from the trusted merge-base tree: a
 *    branch that adds `* -diff` cannot turn its text files into "binary" rows with no lines;
 *  - `--no-ext-diff` and `--no-textconv` ignore any diff or textconv driver from the config;
 *  - `--no-renames` reads a rename as a delete plus an add;
 *  - explicit `a/` and `b/` prefixes and `--no-relative` undo `diff.noprefix`,
 *    `diff.mnemonicPrefix` and `diff.relative`, so paths are always repo-root-relative.
 * `core.quotePath=false` leaves non-ASCII paths unquoted.
 */
function diffArgs(range: DiffRange, extra: readonly string[]): string[] {
  return [
    '-c',
    'core.quotePath=false',
    `--attr-source=${range.mergeBase}`,
    'diff',
    ...extra,
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    '--no-relative',
    '--end-of-options',
    range.mergeBase,
    range.head,
  ];
}

/** `git diff --numstat -z` for `range`, raw. */
export function readNumstatOutput(
  range: DiffRange,
  cwd: string,
  run: GitRunner = nodeGit,
): GitOutput {
  return run(diffArgs(range, ['--numstat', '-z']), cwd);
}

/** Options for {@link readUnifiedOutput}. */
export interface UnifiedOptions {
  /**
   * Pass `--text`: list the lines of every file, even one git takes for binary. One NUL byte
   * is enough for git to call a file binary and print no lines, so a reader that judges the
   * lines themselves (the guard) must not let a file opt out that way.
   */
  readonly text?: boolean;
}

/** `git diff --unified=0` for `range`, raw. The line reader needs zero context lines. */
export function readUnifiedOutput(
  range: DiffRange,
  cwd: string,
  run: GitRunner = nodeGit,
  options: UnifiedOptions = {},
): GitOutput {
  return run(diffArgs(range, ['--unified=0', ...(options.text === true ? ['--text'] : [])]), cwd);
}

/**
 * The content of `path` in the tree of `commit` (`git cat-file blob <commit>:<path>`), never
 * the working tree and never through a textconv driver.
 */
export function readBlob(
  commit: string,
  path: string,
  cwd: string,
  run: GitRunner = nodeGit,
): GitOutput {
  return run(['cat-file', 'blob', `${commit}:${path}`], cwd);
}

/**
 * `git log` over `range` in `format`, one record per commit, merges included. The
 * signature, color and decoration settings of the config are turned off so they cannot add
 * lines to the output.
 */
export function readLogOutput(
  range: DiffRange,
  format: string,
  cwd: string,
  run: GitRunner = nodeGit,
): GitOutput {
  return run(
    [
      '-c',
      'log.showSignature=false',
      'log',
      format,
      '--no-color',
      '--no-decorate',
      '--end-of-options',
      `${range.mergeBase}..${range.head}`,
    ],
    cwd,
  );
}

/** Every file path in the tree of `commit`, NUL-separated (`git ls-tree -r -z`). */
export function readTreePaths(commit: string, cwd: string, run: GitRunner = nodeGit): GitOutput {
  return run(
    ['ls-tree', '-r', '-z', '--name-only', '--full-tree', '--end-of-options', commit],
    cwd,
  );
}
