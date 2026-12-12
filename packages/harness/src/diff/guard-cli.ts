import type { FileReader } from '../manifest.js';
import { loadDiffConfig } from './config.js';
import {
  type DiffRange,
  type GitRunner,
  readHeadPaths,
  readLogOutput,
  readUnifiedOutput,
  resolveRange,
} from './git.js';
import { BAD_TRAILER, detectFindings, DETECTOR_IDS, type GuardRules, guardRules } from './guard.js';
import { parseUnifiedDiff } from './lines.js';
import {
  applyAcknowledgements,
  type JudgedFinding,
  parseTrailers,
  TRAILER_FORMAT,
} from './trailers.js';

/** The shape `harness diff guard --json` prints. */
export interface DiffGuardResult {
  readonly status: 'passed' | 'failed' | 'blocked';
  readonly base: string | null;
  readonly mergeBase: string | null;
  readonly head: string | null;
  /** Every finding, acknowledged or not, in diff order, trailer problems last. */
  readonly findings: JudgedFinding[];
  /** Why the run failed or was blocked; empty when it passed. */
  readonly reasons: string[];
}

/** What `runGuard` needs from the parsed command line and the CLI's io. */
export interface GuardRun {
  readonly dir: string;
  readonly base: string | undefined;
  readonly read: FileReader;
  readonly git: GitRunner;
  readonly warn: (line: string) => void;
}

function blocked(base: string | null, reason: string, range?: DiffRange): DiffGuardResult {
  return {
    status: 'blocked',
    base,
    mergeBase: range?.mergeBase ?? null,
    head: range?.head ?? null,
    findings: [],
    reasons: [reason],
  };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Judge `merge-base..HEAD`: run the detectors, apply the `Diff-Guard` trailers of the range,
 * and fail on any finding left unacknowledged. The guard config comes from the manifest in
 * `dir`, which is the branch being judged; a branch that edits it changes a protected path,
 * so that edit is a `gate-config` finding of its own. Never throws: a git, manifest or parse
 * problem is `blocked`.
 */
export function runGuard(run: GuardRun): DiffGuardResult {
  const loaded = loadDiffConfig(run.dir, run.read);
  if (loaded.kind === 'invalid') return blocked(run.base ?? null, loaded.reason);
  if (loaded.warning !== undefined) run.warn(loaded.warning);
  const base = run.base ?? loaded.config.base;
  if (base === undefined) {
    return blocked(
      null,
      'no base ref: pass --base <ref> or set diff.base in .noctcore/harness.json',
    );
  }
  let rules: GuardRules;
  try {
    rules = guardRules(loaded.config.guard);
  } catch (error) {
    return blocked(base, `diff.guard has a glob that cannot be used: ${message(error)}`);
  }

  const range = resolveRange(base, run.dir, run.git);
  if ('ok' in range) return blocked(base, range.reason);
  const unified = readUnifiedOutput(range, run.dir, run.git);
  if (!unified.ok) return blocked(base, unified.reason, range);
  const tree = readHeadPaths(range, run.dir, run.git);
  if (!tree.ok) return blocked(base, tree.reason, range);
  const log = readLogOutput(range, TRAILER_FORMAT, run.dir, run.git);
  if (!log.ok) return blocked(base, log.reason, range);

  let findings: JudgedFinding[];
  try {
    const paths = new Set(tree.stdout.split('\0').filter((entry) => entry !== ''));
    const detected = detectFindings(parseUnifiedDiff(unified.stdout), rules, (p) => paths.has(p));
    const trailers = parseTrailers(log.stdout);
    findings = applyAcknowledgements(
      [...detected, ...trailers.problems],
      trailers.acknowledgements,
    );
  } catch (error) {
    return blocked(base, message(error), range);
  }
  const open = findings.filter((finding) => finding.acknowledged === null).length;
  return {
    status: open === 0 ? 'passed' : 'failed',
    base,
    mergeBase: range.mergeBase,
    head: range.head,
    findings,
    reasons: open === 0 ? [] : [`${open} unacknowledged finding${open === 1 ? '' : 's'}`],
  };
}

function where(finding: JudgedFinding): string {
  if (finding.file === null) return `commit ${finding.commit?.slice(0, 12) ?? '?'}`;
  return finding.line === null ? finding.file : `${finding.file}:${finding.line}`;
}

/** The human report: a status line, then the findings grouped by detector. */
export function renderGuard(result: DiffGuardResult): string[] {
  const mergeBase =
    result.mergeBase === null ? '' : `, merge base ${result.mergeBase.slice(0, 12)}`;
  const scope = result.base === null ? '' : ` (base ${result.base}${mergeBase})`;
  const out = [`diff guard: ${result.status}${scope}`];
  for (const reason of result.reasons) out.push(`  ${reason}`);
  for (const detector of [...DETECTOR_IDS, BAD_TRAILER]) {
    const group = result.findings.filter((finding) => finding.detector === detector);
    if (group.length === 0) continue;
    out.push('', `${detector} (${group.length})`);
    for (const finding of group) {
      out.push(`  ${where(finding)}  ${finding.message}`);
      if (finding.text !== null) out.push(`    ${finding.text.trim()}`);
      if (finding.acknowledged !== null) {
        const { commit, reason } = finding.acknowledged;
        out.push(`    acknowledged in ${commit.slice(0, 12)}: ${reason}`);
      }
    }
  }
  return out;
}
