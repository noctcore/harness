import { compileGlobs } from './glob.js';
import type { NumstatRow } from './numstat.js';

/** The limits a budget run applies; `null` is no limit on that axis. */
export interface BudgetLimits {
  readonly maxChangedLines: number | null;
  readonly maxChangedFiles: number | null;
}

/** One file of the diff, with the lines it counts for. */
export interface BudgetFile {
  readonly path: string;
  readonly added: number;
  readonly removed: number;
  /** added + removed; always 0 for a binary file. */
  readonly lines: number;
  readonly binary: boolean;
}

export type BudgetStatus = 'passed' | 'failed' | 'blocked';

/** What {@link evaluateBudget} decides, before the git range is attached. */
export interface BudgetEvaluation {
  readonly status: 'passed' | 'failed';
  readonly totals: { readonly lines: number; readonly files: number };
  /** The counted files, most changed lines first (ties by path). */
  readonly files: BudgetFile[];
  /** Matched an `exclude` glob: reported, not counted. */
  readonly excluded: BudgetFile[];
  /** One sentence per limit that was exceeded. */
  readonly reasons: string[];
}

function toFile(row: NumstatRow): BudgetFile {
  return {
    path: row.path,
    added: row.added,
    removed: row.removed,
    lines: row.binary ? 0 : row.added + row.removed,
    binary: row.binary,
  };
}

/**
 * Apply the budget: a row is one file and counts its additions plus deletions, a binary
 * row counts one file and zero lines, an excluded row counts for nothing. Equal to a
 * limit passes. Throws when an `exclude` glob cannot be compiled (the caller reports it
 * as `blocked`).
 */
export function evaluateBudget(
  rows: readonly NumstatRow[],
  limits: BudgetLimits,
  exclude: readonly string[],
): BudgetEvaluation {
  const isExcluded = compileGlobs(exclude);
  const files: BudgetFile[] = [];
  const excluded: BudgetFile[] = [];
  for (const row of rows) (isExcluded(row.path) ? excluded : files).push(toFile(row));
  const byLines = (a: BudgetFile, b: BudgetFile): number =>
    b.lines - a.lines || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  files.sort(byLines);
  excluded.sort(byLines);

  const totals = { lines: files.reduce((sum, file) => sum + file.lines, 0), files: files.length };
  const reasons: string[] = [];
  if (limits.maxChangedLines !== null && totals.lines > limits.maxChangedLines) {
    reasons.push(`${totals.lines} changed lines exceed the limit of ${limits.maxChangedLines}`);
  }
  if (limits.maxChangedFiles !== null && totals.files > limits.maxChangedFiles) {
    reasons.push(`${totals.files} changed files exceed the limit of ${limits.maxChangedFiles}`);
  }
  return { status: reasons.length === 0 ? 'passed' : 'failed', totals, files, excluded, reasons };
}
