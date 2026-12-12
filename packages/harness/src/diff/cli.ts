import { readFileSync } from 'node:fs';
import path from 'node:path';

import type { FileReader } from '../manifest.js';
import { type BudgetEvaluation, type BudgetLimits, evaluateBudget } from './budget.js';
import { loadDiffConfig } from './config.js';
import { type DiffRange, type GitRunner, nodeGit, readNumstatOutput, resolveRange } from './git.js';
import { renderGuard, runGuard } from './guard-cli.js';
import { parseNumstat } from './numstat.js';

/** The side effects of `harness diff`, real or faked in tests. */
export interface DiffIO {
  readonly cwd: string;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly read?: FileReader;
  readonly git?: GitRunner;
}

export const DIFF_USAGE = `Usage:
  harness diff budget [--base <ref>] [--max-lines <n>] [--max-files <n>] [--json] [--dir <path>]
  harness diff guard --base <ref> [--json] [--dir <path>]

Both read the branch as the merge-base of <ref> and HEAD, up to HEAD, with renames read as a
delete plus an add.

budget measures changed lines (additions plus deletions) and changed files against a limit; a
binary file counts as one file and no lines.

guard flags what turns a red gate green without fixing anything, by detector:
  focus-or-skip      an added .only( .skip( .todo( .skipIf( .runIf( .if( xit( xdescribe( xtest( fit(
                     fdescribe( in a test file, the ['only'] bracket forms and calls split over lines. The call
                     forms (.only( .skip( .todo( .only.each .skip.each and ['only'](...)) match any receiver; .skipIf(
                     .runIf( .if( , a bracket form that is not a call and a line ending in .only,
                     .skip or .todo (an alias) need a test API receiver (it, test, describe, tap, ...)
  new-suppression    an added suppression in a non-test source file: a TypeScript ignore,
                     expect-error or nocheck directive, an ESLint disable comment, a cast to any,
                     or a coverage-ignore pragma (istanbul, c8, v8, node:coverage)
  gate-config        any change under a protected path, matched case-insensitively (.noctcore,
                     .noctcore/** and the legacy config dir always, symlinks included)
  assertion-gutting  a changed test file that removes more assertion lines than it adds, or a
                     deleted test file whose source file still exists at HEAD
  guard reads files with --text (a NUL byte hides nothing) and its config from the manifest
  committed at HEAD, never the working tree. A tripwire, not a proof: see the guide's limits.
  A line only moved within a file (removed and added again, identical) is not a finding. A commit
  in the range acknowledges findings with the trailer
    Diff-Guard: <detector-id> <path-glob>: <reason>
  (only that detector, only paths the glob matches); a trailer without a reason, with an unknown
  detector or a bad glob is itself a finding (bad-trailer).

Options:
  --base <ref>      The branch to measure against. budget: defaults to diff.base in the
                    manifest. guard: required, and diff.base is never read (the branch
                    being judged could point it at HEAD and hide its own changes)
  --max-lines <n>   budget: limit on changed lines (overrides diff.budget.maxChangedLines)
  --max-files <n>   budget: limit on changed files (overrides diff.budget.maxChangedFiles)
  --json            Print the machine-readable result instead of the report
  --dir <path>      The repository root (default: the current directory)
  --help            Print this help and exit

The manifest (.noctcore/harness.json) key:
  "diff": { "base": "origin/main",
            "budget": { "maxChangedLines": 800, "maxChangedFiles": 40, "exclude": ["pnpm-lock.yaml"] },
            "guard": { "protected": ["eslint.config.*"], "testFiles": [], "sourceFiles": [], "assertions": [] } }
  diff.base is read by diff budget only; diff guard ignores it and always needs --base.
  Globs are repo-relative; excluded files are listed, not counted. Every guard list adds to the
  defaults and cannot remove one.

Exit codes: 0 passed (within budget, equal to a limit passes; no unacknowledged finding), 1 failed
(over budget; an unacknowledged finding), 2 blocked: no budget configured, no base ref, a bad ref
or no merge base, a git older than 2.40, an unreadable manifest (including
both .noctcore/ and .nightcore/ ones, or a newer schemaVersion), or a usage error. --manifest is not
accepted: the default manifest is always read.`;

interface DiffArgs {
  readonly sub: string | undefined;
  readonly dir: string;
  readonly base: string | undefined;
  readonly maxLines: string | undefined;
  readonly maxFiles: string | undefined;
  readonly json: boolean;
  readonly help: boolean;
  readonly problems: string[];
}

const VALUE_FLAGS = new Set(['--base', '--max-lines', '--max-files', '--dir']);

function parseDiffArgs(argv: readonly string[], cwd: string): DiffArgs {
  const values = new Map<string, string>();
  const positionals: string[] = [];
  const problems: string[] = [];
  let json = false;
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    const eq = arg.indexOf('=');
    const name = arg.startsWith('--') && eq !== -1 ? arg.slice(0, eq) : arg;
    if (arg === '--json') json = true;
    else if (arg === '--help' || arg === '-h') help = true;
    else if (VALUE_FLAGS.has(name)) {
      if (name !== arg) values.set(name, arg.slice(eq + 1));
      else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) problems.push(`${arg} needs a value`);
        else {
          values.set(arg, next);
          i += 1;
        }
      }
    } else if (arg.startsWith('-')) problems.push(`unknown option ${arg}`);
    else positionals.push(arg);
  }
  if (positionals.length > 1) problems.push(`unexpected argument ${positionals[1] ?? ''}`);
  return {
    sub: positionals[0],
    dir: path.resolve(cwd, values.get('--dir') ?? '.'),
    base: values.get('--base'),
    maxLines: values.get('--max-lines'),
    maxFiles: values.get('--max-files'),
    json,
    help,
    problems,
  };
}

/** The shape `--json` prints. */
export interface DiffBudgetResult {
  readonly status: 'passed' | 'failed' | 'blocked';
  readonly base: string | null;
  readonly mergeBase: string | null;
  readonly head: string | null;
  readonly totals: { readonly lines: number; readonly files: number };
  readonly limits: BudgetLimits;
  readonly excluded: BudgetEvaluation['excluded'];
  readonly files: BudgetEvaluation['files'];
  /** Why the run failed or was blocked; empty when it passed. */
  readonly reasons: string[];
}

function blocked(
  base: string | null,
  limits: BudgetLimits,
  reason: string,
  range?: DiffRange,
): DiffBudgetResult {
  return {
    status: 'blocked',
    base,
    mergeBase: range?.mergeBase ?? null,
    head: range?.head ?? null,
    totals: { lines: 0, files: 0 },
    limits,
    excluded: [],
    files: [],
    reasons: [reason],
  };
}

const NO_LIMITS: BudgetLimits = { maxChangedLines: null, maxChangedFiles: null };
const TABLE_ROWS = 10;

function renderTable(result: DiffBudgetResult): string[] {
  const out: string[] = [];
  const limit = (value: number | null): string => (value === null ? 'no limit' : `limit ${value}`);
  const mergeBase =
    result.mergeBase === null ? '' : `, merge base ${result.mergeBase.slice(0, 12)}`;
  const where = result.base === null ? '' : ` (base ${result.base}${mergeBase})`;
  out.push(`diff budget: ${result.status}${where}`);
  for (const reason of result.reasons) out.push(`  ${reason}`);
  if (result.status !== 'blocked') {
    out.push(
      `  changed lines: ${result.totals.lines} (${limit(result.limits.maxChangedLines)})`,
      `  changed files: ${result.totals.files} (${limit(result.limits.maxChangedFiles)})`,
    );
    const top = result.files.slice(0, TABLE_ROWS);
    if (top.length > 0) {
      const width = Math.max(...top.map((file) => String(file.lines).length), 5);
      out.push('', `  top files by changed lines:`);
      for (const file of top) {
        const note = file.binary ? ' (binary)' : ` (+${file.added} -${file.removed})`;
        out.push(`  ${String(file.lines).padStart(width)}  ${file.path}${note}`);
      }
      if (result.files.length > top.length) {
        out.push(`  ... and ${result.files.length - top.length} more files`);
      }
    }
    if (result.excluded.length > 0) {
      out.push('', `  excluded (reported, not counted): ${result.excluded.length} files`);
      for (const file of result.excluded.slice(0, TABLE_ROWS)) {
        const note = file.binary ? 'binary' : `+${file.added} -${file.removed}`;
        out.push(`    ${file.path} (${note})`);
      }
      if (result.excluded.length > TABLE_ROWS) {
        out.push(`    ... and ${result.excluded.length - TABLE_ROWS} more`);
      }
    }
  }
  return out;
}

function parseLimitFlag(flag: string, raw: string | undefined): number | null | string {
  if (raw === undefined) return null;
  if (!/^\d+$/u.test(raw)) return `${flag} ${raw} is not a whole number`;
  return Number(raw);
}

/**
 * Run `harness diff ...` (everything after the `diff` token). Returns the exit code:
 * 0 passed, 1 failed, 2 blocked or a usage error. Never throws on a git or manifest problem.
 */
export function runDiffCli(argv: readonly string[], io: DiffIO): number {
  const args = parseDiffArgs(argv, io.cwd);
  if (args.help) {
    io.stdout(DIFF_USAGE);
    return 0;
  }
  const usage = (message: string): number => {
    io.stderr(`diff: ${message}`);
    io.stderr(DIFF_USAGE);
    return 2;
  };
  if (args.problems.length > 0) return usage(args.problems.join('; '));
  if (args.sub === 'guard') return guard(args, io);
  if (args.sub !== 'budget') {
    return usage(
      args.sub === undefined ? 'a subcommand is required' : `unknown subcommand ${args.sub}`,
    );
  }
  const maxLines = parseLimitFlag('--max-lines', args.maxLines);
  const maxFiles = parseLimitFlag('--max-files', args.maxFiles);
  if (typeof maxLines === 'string') return usage(maxLines);
  if (typeof maxFiles === 'string') return usage(maxFiles);

  const result = measure(args, maxLines, maxFiles, io);
  if (args.json) io.stdout(JSON.stringify(result));
  else for (const line of renderTable(result)) io.stdout(line);
  return result.status === 'passed' ? 0 : result.status === 'failed' ? 1 : 2;
}

function guard(args: DiffArgs, io: DiffIO): number {
  if (args.maxLines !== undefined || args.maxFiles !== undefined) {
    io.stderr('diff: --max-lines and --max-files belong to diff budget, not diff guard');
    io.stderr(DIFF_USAGE);
    return 2;
  }
  const result = runGuard({
    dir: args.dir,
    base: args.base,
    git: io.git ?? nodeGit,
    warn: io.stderr,
  });
  if (args.json) io.stdout(JSON.stringify(result));
  else for (const line of renderGuard(result)) io.stdout(line);
  return result.status === 'passed' ? 0 : result.status === 'failed' ? 1 : 2;
}

function measure(
  args: DiffArgs,
  maxLines: number | null,
  maxFiles: number | null,
  io: DiffIO,
): DiffBudgetResult {
  const read: FileReader =
    io.read ??
    ((file) => {
      try {
        return readFileSync(file, 'utf8');
      } catch {
        return null;
      }
    });
  const run = io.git ?? nodeGit;

  const loaded = loadDiffConfig(args.dir, read);
  if (loaded.kind === 'invalid') return blocked(args.base ?? null, NO_LIMITS, loaded.reason);
  if (loaded.warning !== undefined) io.stderr(loaded.warning);
  const budget = loaded.config.budget;
  const limits: BudgetLimits = {
    maxChangedLines: maxLines ?? budget?.maxChangedLines ?? null,
    maxChangedFiles: maxFiles ?? budget?.maxChangedFiles ?? null,
  };
  const base = args.base ?? loaded.config.base;

  if (limits.maxChangedLines === null && limits.maxChangedFiles === null) {
    return blocked(
      base ?? null,
      limits,
      'no diff budget is configured: set diff.budget.maxChangedLines or maxChangedFiles in .noctcore/harness.json, or pass --max-lines or --max-files (a skipped check proves nothing, so this is blocked, not passed)',
    );
  }
  if (base === undefined) {
    return blocked(
      null,
      limits,
      'no base ref: pass --base <ref> or set diff.base in .noctcore/harness.json',
    );
  }

  const range = resolveRange(base, args.dir, run);
  if ('ok' in range) return blocked(base, limits, range.reason);

  const numstat = readNumstatOutput(range, args.dir, run);
  if (!numstat.ok) return blocked(base, limits, numstat.reason, range);
  let evaluation: BudgetEvaluation;
  try {
    evaluation = evaluateBudget(parseNumstat(numstat.stdout), limits, budget?.exclude ?? []);
  } catch (error) {
    return blocked(base, limits, error instanceof Error ? error.message : String(error), range);
  }
  return {
    status: evaluation.status,
    base,
    mergeBase: range.mergeBase,
    head: range.head,
    totals: evaluation.totals,
    limits,
    excluded: evaluation.excluded,
    files: evaluation.files,
    reasons: evaluation.reasons,
  };
}
