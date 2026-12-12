import { CONFIG_DIR, LEGACY_CONFIG_DIR } from '../paths.js';
import type { DiffGuardConfig } from './config.js';
import { compileGlobs } from './glob.js';
import type { DiffLine, FileLines } from './lines.js';

/*
 * The diff guard's detectors: pure over the parsed diff (`FileLines[]`) and a probe that
 * answers whether a path exists at HEAD. No git and no file system here; `cli.ts` owns that.
 *
 * Only ADDED lines are findings, except `assertion-gutting`, which by definition weighs the
 * removed lines of a test file against its added ones. A line that is only moved (removed and
 * added again with exactly the same text, indentation included, in the same file) is not a new
 * finding: each removed line cancels one identical added line of that file.
 */

/** The detector ids. Public: a `Diff-Guard` trailer names one of them. */
export const DETECTOR_IDS = [
  'focus-or-skip',
  'new-suppression',
  'gate-config',
  'assertion-gutting',
] as const;

export type DetectorId = (typeof DETECTOR_IDS)[number];

/** The id of a finding about a `Diff-Guard` trailer itself; it can never be acknowledged. */
export const BAD_TRAILER = 'bad-trailer';

/** One thing the guard objects to. */
export interface GuardFinding {
  readonly detector: DetectorId | typeof BAD_TRAILER;
  /** The repo-relative path; null for a trailer problem (see `commit`). */
  readonly file: string | null;
  /** The line in the new file (old file for a removed line); null for a whole-file finding. */
  readonly line: number | null;
  /** The offending line's text, when there is one. */
  readonly text: string | null;
  /** What is wrong, in one sentence. */
  readonly message: string;
  /** For a `bad-trailer` finding: the commit that carries the trailer. */
  readonly commit?: string;
}

/**
 * Protected by default. The manifest lives under these, so the guard config does too. The
 * folder entry itself is listed too: a branch that adds the folder as a symlink changes the
 * path `.noctcore`, not anything below it. Protected paths match case-insensitively, so
 * `.NOCTCORE/` on a case-insensitive file system is caught as well.
 */
export const DEFAULT_PROTECTED = [
  CONFIG_DIR,
  `${CONFIG_DIR}/**`,
  LEGACY_CONFIG_DIR,
  `${LEGACY_CONFIG_DIR}/**`,
] as const;

/** Test files by default: the common JS, TS, Go and Python conventions. */
export const DEFAULT_TEST_FILES = [
  '**/*.test.*',
  '**/*.spec.*',
  '**/__tests__/**',
  '**/*_test.go',
  '**/test_*.py',
  '**/*_test.py',
] as const;

/** Source files where a new suppression counts by default (test files are never source). */
export const DEFAULT_SOURCE_FILES = [
  '**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
  '**/*.{vue,svelte,astro}',
] as const;

/** Text that marks an assertion line by default (see {@link containsMarker}). */
export const DEFAULT_ASSERTIONS = ['expect(', 'expect.', 'assert', 'toThrow', '.should'] as const;

/*
 * The patterns are regular expressions written so that this file's own source never matches
 * them (a `\s+` or a character class sits inside each marker), so the guard can judge itself.
 *
 * Call forms (`.only(`, `.skip(`, `.todo(`, `.only.each`, `.skip.each` and the bracket calls
 * `x['only'](`) are flagged on any receiver: a guard prefers a false positive, which a trailer
 * acknowledges, to a miss. The forms that are plain code far more often are flagged only when the
 * receiver is a test API (`it`, `test`, `describe`, `suite`, `context` or `bench`, with an `x` or
 * `f` prefix on the first five, or `tap`, `tape`, `specify`, `QUnit`; optionally behind `vi.`,
 * `vitest.`, `jest.`, `global.`, `globalThis.` or `Deno.`; then any chain as in `test.concurrent.only`): `.if(`, `.skipIf(`,
 * `.runIf(`, a bracket form that is not a call, and an alias at the end of a line. So `config.if(`,
 * `obj['skip']` as data and `x = opts.only,` are not findings.
 */
const ARGS = String.raw`\((?:[^()]|\([^()]*\))*\)`;
const TEST_API = String.raw`(?<![\w$.])(?:(?:vi|vitest|jest|global|globalThis|Deno)\.)?(?:[xf]?(?:it|test|describe|suite|context)|bench|tape?|specify|QUnit)(?![\w$])(?:\.[\w$]+(?:\s*${ARGS})?)*?`;

const FOCUS_OR_SKIP: readonly RegExp[] = [
  /\.(?:only|skip|todo)\s*\(/u,
  /\.(?:only|skip)\.each\b/u,
  /\[\s*(['"`])(?:only|skip|todo)\1\s*\]\s*\(/u,
  new RegExp(String.raw`${TEST_API}\.(?:skipIf|runIf|if)\s*\(`, 'u'),
  new RegExp(
    String.raw`${TEST_API}\[\s*(['"` + '`' + String.raw`])(?:only|skip|todo)\1\s*\](?!\s*\()`,
    'u',
  ),
  new RegExp(String.raw`${TEST_API}\.(?:only|skip|todo)\s*[;,]?\s*$`, 'u'),
  /(?<![\w$.])(?:xit|xdescribe|xtest|fit|fdescribe)\s*\(/u,
];

/** A call split over two lines: `it.` at the end of one line, `only(` at the start of the next. */
const SPLIT_HEAD = /\.\s*$/u;
const SPLIT_TAIL = /^\s*(?:only|skip|todo)\s*\(/u;

const SUPPRESSIONS: readonly RegExp[] = [
  /@ts-(?:ignore|expect-error|nocheck)\b/u,
  /\beslint[-]disable/u,
  /\bas\s+any\b/u,
  /<\s*any\s*>/u,
  /\b(?:istanbul|c8|v8)\s+ignore\b/u,
  /\bnode:coverage\s+(?:ignore|disable)\b/u,
];

/** The compiled rules a run applies: the defaults plus whatever the manifest adds. */
export interface GuardRules {
  readonly isProtected: (path: string) => boolean;
  readonly isTest: (path: string) => boolean;
  readonly isSource: (path: string) => boolean;
  readonly assertions: readonly string[];
}

/** `text` in Unicode NFC, lower-cased: the form paths and protected globs are compared in. */
function folded(text: string): string {
  return text.normalize('NFC').toLowerCase();
}

/**
 * A matcher over `patterns` that ignores case and the Unicode normalization form (a path git
 * holds as NFD still meets an NFC glob). Only simple case mapping: full Unicode case folding
 * is a documented limit.
 */
function caseInsensitive(patterns: readonly string[]): (path: string) => boolean {
  const match = compileGlobs(patterns.map(folded));
  return (path) => match(folded(path));
}

/** Compile the rules. Throws when a glob from the manifest cannot be compiled. */
export function guardRules(config: DiffGuardConfig = {}): GuardRules {
  return {
    isProtected: caseInsensitive([...DEFAULT_PROTECTED, ...(config.protected ?? [])]),
    isTest: compileGlobs([...DEFAULT_TEST_FILES, ...(config.testFiles ?? [])]),
    isSource: compileGlobs([...DEFAULT_SOURCE_FILES, ...(config.sourceFiles ?? [])]),
    assertions: [...DEFAULT_ASSERTIONS, ...(config.assertions ?? [])],
  };
}

const IDENT = /[\w$]/u;

/**
 * Whether `marker` occurs in `text`. A marker that starts with an identifier character needs a
 * non-identifier before it, so `assert` does not match inside `reassert`.
 */
function containsMarker(text: string, marker: string): boolean {
  const bounded = IDENT.test(marker[0] ?? '');
  for (let at = text.indexOf(marker); at !== -1; at = text.indexOf(marker, at + 1)) {
    if (!bounded || at === 0 || !IDENT.test(text[at - 1] ?? '')) return true;
  }
  return false;
}

function isAssertion(text: string, rules: GuardRules): boolean {
  return rules.assertions.some((marker) => containsMarker(text, marker));
}

/** The added lines of `file` that are not just a removed line of the same file put back. */
function newlyAdded(file: FileLines): DiffLine[] {
  const removed = new Map<string, number>();
  for (const { text } of file.removed) removed.set(text, (removed.get(text) ?? 0) + 1);
  return file.added.filter(({ text }) => {
    const left = removed.get(text) ?? 0;
    if (left === 0) return true;
    removed.set(text, left - 1);
    return false;
  });
}

function describeChange(file: FileLines): string {
  if (file.modeOnly) return 'its file mode changed';
  const what = file.binary ? 'binary file ' : '';
  return `${what}${file.change === 'modified' ? 'changed' : file.change}`;
}

/**
 * The source files a test file stands for, by naming convention: `a.test.ts` and `a.spec.ts`
 * stand for `a.ts`; `x/__tests__/a.ts` and `x/__tests__/a.test.ts` for `x/a.ts`; `a_test.go`
 * for `a.go`; `test_a.py` and `a_test.py` for `a.py`. A test file named any other way maps
 * to nothing.
 */
export function sourceCandidates(testPath: string): string[] {
  const slash = testPath.lastIndexOf('/');
  const dir = slash === -1 ? '' : testPath.slice(0, slash + 1);
  const base = testPath.slice(slash + 1);
  const bases = new Set<string>();
  const marker = /^(.+)\.(?:test|spec)(\.[^/]+)$/u.exec(base);
  if (marker !== null) bases.add(`${marker[1] ?? ''}${marker[2] ?? ''}`);
  const goOrPy = /^(.+)_test\.(go|py)$/u.exec(base);
  if (goOrPy !== null) bases.add(`${goOrPy[1] ?? ''}.${goOrPy[2] ?? ''}`);
  const py = /^test_(.+\.py)$/u.exec(base);
  if (py !== null) bases.add(py[1] ?? '');

  const tests = dir.lastIndexOf('__tests__/');
  if (tests !== -1 && (tests === 0 || dir[tests - 1] === '/')) {
    // A file in a `__tests__` folder stands for the file of the same name one folder up.
    const parent = dir.slice(0, tests) + dir.slice(tests + '__tests__/'.length);
    if (bases.size === 0) bases.add(base);
    return [...bases].map((b) => `${parent}${b}`);
  }
  return [...bases].map((b) => `${dir}${b}`);
}

function lineFindings(
  file: FileLines,
  detector: 'focus-or-skip' | 'new-suppression',
  patterns: readonly RegExp[],
  message: string,
): GuardFinding[] {
  return newlyAdded(file)
    .filter(({ text }) => patterns.some((pattern) => pattern.test(text)))
    .map(({ line, text }) => ({ detector, file: file.path, line, text, message }));
}

/** Focus or skip calls split as `it.` + newline + `only(`, over two adjacent added lines. */
function splitFocusFindings(file: FileLines, message: string): GuardFinding[] {
  const added = newlyAdded(file);
  const findings: GuardFinding[] = [];
  added.forEach((tail, index) => {
    const head = added[index - 1];
    if (head === undefined || head.line !== tail.line - 1) return;
    if (!SPLIT_HEAD.test(head.text) || !SPLIT_TAIL.test(tail.text)) return;
    findings.push({
      detector: 'focus-or-skip',
      file: file.path,
      line: tail.line,
      text: tail.text,
      message,
    });
  });
  return findings;
}

function guttingFinding(
  file: FileLines,
  rules: GuardRules,
  exists: (path: string) => boolean,
): GuardFinding | null {
  if (file.change === 'deleted') {
    const source = sourceCandidates(file.path).find(exists);
    if (source === undefined) return null;
    return {
      detector: 'assertion-gutting',
      file: file.path,
      line: null,
      text: null,
      message: `test file deleted while its source ${source} still exists at HEAD`,
    };
  }
  if (file.change !== 'modified') return null;
  const removed = file.removed.filter(({ text }) => isAssertion(text, rules));
  const added = file.added.filter(({ text }) => isAssertion(text, rules)).length;
  if (removed.length <= added) return null;
  return {
    detector: 'assertion-gutting',
    file: file.path,
    // The first removed assertion, numbered in the old file.
    line: removed[0]?.line ?? null,
    text: removed[0]?.text ?? null,
    message: `removed ${removed.length} assertion lines and added ${added}`,
  };
}

/**
 * Run every detector over the diff. `exists` answers whether a repo-relative path exists at
 * HEAD (for a deleted test file). Findings come in diff order, file by file.
 */
export function detectFindings(
  files: readonly FileLines[],
  rules: GuardRules,
  exists: (path: string) => boolean,
): GuardFinding[] {
  const findings: GuardFinding[] = [];
  for (const file of files) {
    if (rules.isProtected(file.path)) {
      findings.push({
        detector: 'gate-config',
        file: file.path,
        line: null,
        text: null,
        message: `protected path: ${describeChange(file)}`,
      });
    }
    if (rules.isTest(file.path)) {
      const focus = 'a focused, skipped or todo test';
      findings.push(
        ...[
          ...lineFindings(file, 'focus-or-skip', FOCUS_OR_SKIP, focus),
          ...splitFocusFindings(file, focus),
        ].sort((a, b) => (a.line ?? 0) - (b.line ?? 0)),
      );
      const gutting = guttingFinding(file, rules, exists);
      if (gutting !== null) findings.push(gutting);
    } else if (rules.isSource(file.path)) {
      findings.push(
        ...lineFindings(file, 'new-suppression', SUPPRESSIONS, 'a new suppression in source'),
      );
    }
  }
  return findings;
}
