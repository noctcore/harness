/**
 * Whether the recorded verdicts of the required reviewers hold for the tree as
 * it is now. Pure: the caller reads the records and the tree.
 *
 *   passed   the record's verdict is an accepting token AND its commit and
 *            fingerprint both equal the current tree's
 *   failed   the verdict is not accepting, the tree moved since (a different
 *            commit, or the same commit with other file content), or the
 *            record cannot be read
 *   blocked  there is no record, or nowhere to look for one
 */
import type { ITreeFingerprint } from './fingerprint.js';
import { type IVerdictRecord, sameReviewer } from './record.js';

export type VerdictStatus = 'passed' | 'failed' | 'blocked';

/** A reviewer's record as the caller found it. */
export type RecordLookup =
  | { kind: 'record'; record: IVerdictRecord }
  | { kind: 'missing' }
  | { kind: 'unreadable'; reason: string };

export interface IReviewerResult {
  reviewer: string;
  status: VerdictStatus;
  reason: string;
  verdict?: string;
}

export const DEFAULT_ACCEPT: readonly string[] = ['MERGE', 'PASS'];

export function judgeReviewer(
  reviewer: string,
  lookup: RecordLookup,
  tree: ITreeFingerprint,
  accept: readonly string[],
): IReviewerResult {
  if (lookup.kind === 'missing') {
    return { reviewer, status: 'blocked', reason: 'no verdict recorded' };
  }
  if (lookup.kind === 'unreadable') {
    return { reviewer, status: 'failed', reason: `the record is unusable: ${lookup.reason}` };
  }
  const { record } = lookup;
  if (!sameReviewer(record.reviewer, reviewer)) {
    return {
      reviewer,
      status: 'failed',
      reason: `the record belongs to reviewer ${JSON.stringify(record.reviewer)}`,
    };
  }
  const verdict = record.verdict;
  if (!accept.includes(verdict)) {
    return {
      reviewer,
      status: 'failed',
      verdict,
      reason: `verdict ${verdict} is not one of ${accept.join(', ')}`,
    };
  }
  if (record.commit !== tree.commit) {
    return {
      reviewer,
      status: 'failed',
      verdict,
      reason: `stale: it judged commit ${record.commit}, the tree is at ${tree.commit}`,
    };
  }
  if (record.fingerprint !== tree.fingerprint) {
    return {
      reviewer,
      status: 'failed',
      verdict,
      reason: 'stale: the files changed since it was recorded',
    };
  }
  return { reviewer, status: 'passed', verdict, reason: `${verdict} for this tree` };
}

/** The process exit code: 0 all passed, 1 a failure, 2 a block; the worst wins. */
export function exitCodeFor(results: readonly IReviewerResult[]): number {
  if (results.some((r) => r.status === 'blocked')) return 2;
  if (results.some((r) => r.status === 'failed')) return 1;
  return 0;
}
