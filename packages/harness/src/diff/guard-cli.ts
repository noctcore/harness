import path from 'node:path';

import { LEGACY_MANIFEST_RELATIVE_PATH, MANIFEST_RELATIVE_PATH } from '../paths.js';
import { loadDiffConfig } from './config.js';
import {
  type DiffRange,
  type GitRunner,
  readBlob,
  readLogOutput,
  readNumstatOutput,
  readTreePaths,
  readUnifiedOutput,
  resolveRange,
} from './git.js';
import { BAD_TRAILER, detectFindings, DETECTOR_IDS, type GuardRules, guardRules } from './guard.js';
import { parseUnifiedDiff } from './lines.js';
import { parseNumstat } from './numstat.js';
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
 * The manifest files of `commit`, read from its tree (never the working tree, so neither an
 * uncommitted edit nor a symlinked config folder can change the rules). Only the two paths the
 * manifest loader reads, and only when the tree holds them as files.
 */
function readCommittedManifests(
  commit: string,
  paths: ReadonlySet<string>,
  run: GuardRun,
): Map<string, string> | string {
  const files = new Map<string, string>();
  for (const rel of [MANIFEST_RELATIVE_PATH, LEGACY_MANIFEST_RELATIVE_PATH]) {
    if (!paths.has(rel)) continue;
    const blob = readBlob(commit, rel, run.dir, run.git);
    if (!blob.ok) return `cannot read ${rel} at HEAD: ${blob.reason}`;
    files.set(path.join(run.dir, rel), blob.stdout);
  }
  return files;
}

/**
 * Judge `merge-base..HEAD`: run the detectors, apply the `Diff-Guard` trailers of the range,
 * and fail on any finding left unacknowledged. The guard config comes from the manifest
 * committed at HEAD, the branch being judged; a branch that edits it changes a protected
 * path, so that edit is a `gate-config` finding of its own. The base ref is never read from
 * that manifest: a branch whose own `diff.base` named HEAD would judge an empty range and hide
 * every finding, its manifest edit included. Without `--base` the run is `blocked`. Never
 * throws: a git, manifest or parse problem is `blocked`.
 */
export function runGuard(run: GuardRun): DiffGuardResult {
  const base = run.base;
  if (base === undefined) {
    return blocked(
      null,
      'no base ref: pass --base <ref> (diff guard never takes diff.base from the branch it judges)',
    );
  }
  const headSha = run.git(['rev-parse', '--verify', 'HEAD'], run.dir);
  if (!headSha.ok) return blocked(base, `cannot resolve HEAD: ${headSha.reason}`);
  const head = headSha.stdout.trim();
  const tree = readTreePaths(head, run.dir, run.git);
  if (!tree.ok) return blocked(base, tree.reason);
  const paths = new Set(tree.stdout.split('\0').filter((entry) => entry !== ''));
  const manifests = readCommittedManifests(head, paths, run);
  if (typeof manifests === 'string') return blocked(base, manifests);

  const loaded = loadDiffConfig(run.dir, (file) => manifests.get(file) ?? null);
  if (loaded.kind === 'invalid') return blocked(base, loaded.reason);
  if (loaded.warning !== undefined) run.warn(loaded.warning);
  let rules: GuardRules;
  try {
    rules = guardRules(loaded.config.guard);
  } catch (error) {
    return blocked(base, `diff.guard has a glob that cannot be used: ${message(error)}`);
  }

  const range = resolveRange(base, run.dir, run.git);
  if ('ok' in range) return blocked(base, range.reason);
  if (range.head !== head) return blocked(base, 'HEAD moved while the guard was reading it', range);
  const unified = readUnifiedOutput(range, run.dir, run.git, { text: true });
  if (!unified.ok) return blocked(base, unified.reason, range);
  const numstat = readNumstatOutput(range, run.dir, run.git);
  if (!numstat.ok) return blocked(base, numstat.reason, range);
  const log = readLogOutput(range, TRAILER_FORMAT, run.dir, run.git);
  if (!log.ok) return blocked(base, log.reason, range);

  let findings: JudgedFinding[];
  try {
    // Read with --text, every file has its lines; numstat still says which ones git calls binary.
    const binary = new Set(
      parseNumstat(numstat.stdout)
        .filter((row) => row.binary)
        .map((row) => row.path),
    );
    const files = parseUnifiedDiff(unified.stdout).map((file) => ({
      ...file,
      binary: binary.has(file.path),
    }));
    const detected = detectFindings(files, rules, (p) => paths.has(p));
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
