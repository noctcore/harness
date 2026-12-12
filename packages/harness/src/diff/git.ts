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
      reason: `git ${args[0] ?? ''} failed${detail === '' ? '' : `: ${detail}`}`,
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

/**
 * Resolve `git merge-base <base> HEAD` and HEAD itself. A bad ref, no common ancestor
 * (or a shallow clone that lacks it) and a repo with no commit are all a failure the
 * caller reports as `blocked`, never a pass.
 */
export function resolveRange(
  base: string,
  cwd: string,
  run: GitRunner = nodeGit,
): DiffRange | GitFailure {
  const head = run(['rev-parse', '--verify', '--end-of-options', 'HEAD'], cwd);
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
 * The flags both readers share: renames read as a delete plus an add, no external
 * diff driver or textconv from the repo's config, and no colour.
 */
const DIFF_FLAGS = ['--no-renames', '--no-ext-diff', '--no-textconv', '--no-color'] as const;

/** `git diff --numstat -z` for `range`, raw. */
export function readNumstatOutput(
  range: DiffRange,
  cwd: string,
  run: GitRunner = nodeGit,
): GitOutput {
  return run(
    ['diff', '--numstat', '-z', ...DIFF_FLAGS, '--end-of-options', range.mergeBase, range.head],
    cwd,
  );
}

/** `git diff --unified=0` for `range`, raw, with paths left unquoted. */
export function readUnifiedOutput(
  range: DiffRange,
  cwd: string,
  run: GitRunner = nodeGit,
): GitOutput {
  return run(
    [
      '-c',
      'core.quotePath=false',
      'diff',
      '--unified=0',
      ...DIFF_FLAGS,
      '--end-of-options',
      range.mergeBase,
      range.head,
    ],
    cwd,
  );
}
