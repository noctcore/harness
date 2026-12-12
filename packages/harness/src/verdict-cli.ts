/*
 * `harness verdict`: reviewer verdicts pinned to the tree they judged.
 *
 *   harness verdict record --reviewer <name> [--model <id>] [--base <ref>] --from <file|->
 *   harness verdict check --require <name>[,<name>...] [--json]
 *
 * `record` reads a reviewer's output, takes its LAST `VERDICT: <TOKEN>` line and
 * stores it with the commit and content fingerprint of the tree. `check` passes
 * only when each required reviewer's record accepts AND still matches the tree.
 * No network. The logic lives in `verdict/`; this module is the argument and
 * output layer.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { type FileReader } from './manifest.js';
import {
  exitCodeFor,
  type IReviewerResult,
  judgeReviewer,
  type RecordLookup,
} from './verdict/check.js';
import { loadVerdictConfig } from './verdict/config.js';
import { type ITreeFingerprint, treeFingerprint } from './verdict/fingerprint.js';
import { parseVerdict } from './verdict/parse.js';
import {
  contained,
  type IVerdictRecord,
  recordPath,
  serializeRecord,
  VERDICT_SCHEMA_VERSION,
} from './verdict/record.js';
import { readRecord, writeAtomic } from './verdict/store.js';

/** The surface the command touches, real by default and faked in tests. */
export interface VerdictIO {
  cwd: string;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  /** The text of a file, or `-` for stdin; throws when it cannot be read. */
  readInput?: (from: string, cwd: string) => Buffer;
  /** Reads the manifest. */
  read?: FileReader;
  /** The current time, for `recordedAt`. */
  now?: () => Date;
  tree?: (repo: string) => ITreeFingerprint;
  /** The current branch name, or `HEAD` when detached. */
  branch?: (repo: string) => string;
}

interface VerdictArgs {
  action: string | undefined;
  reviewer: string | undefined;
  model: string | undefined;
  base: string | undefined;
  from: string | undefined;
  dir: string | undefined;
  repo: string | undefined;
  require: string | undefined;
  json: boolean;
  help: boolean;
  /** Flags that ended the line, or that this command does not know. */
  problems: string[];
}

const VALUE_FLAGS = ['reviewer', 'model', 'base', 'from', 'dir', 'repo', 'require'] as const;

function parseVerdictArgs(argv: readonly string[]): VerdictArgs {
  const out: VerdictArgs = {
    action: undefined,
    reviewer: undefined,
    model: undefined,
    base: undefined,
    from: undefined,
    dir: undefined,
    repo: undefined,
    require: undefined,
    json: false,
    help: false,
    problems: [],
  };
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--json') out.json = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '-' || !arg.startsWith('-')) positionals.push(arg);
    else {
      const [flag = '', inline] = arg.startsWith('--') ? arg.slice(2).split(/=(.*)/su) : [arg];
      const key = VALUE_FLAGS.find((k) => k === flag);
      if (key === undefined) {
        out.problems.push(`unknown option ${arg}`);
        continue;
      }
      const next = argv[i + 1];
      const value =
        inline ??
        (next !== undefined && (next === '-' || !next.startsWith('--')) ? next : undefined);
      if (value === undefined) {
        out.problems.push(`--${key} needs a value`);
        continue;
      }
      if (inline === undefined) i += 1;
      out[key] = value;
    }
  }
  out.action = positionals[0];
  if (positionals.length > 1) out.problems.push(`unexpected argument ${positionals[1]}`);
  return out;
}

export const VERDICT_HELP = `harness verdict: reviewer verdicts pinned to the tree they judged

Usage:
  harness verdict record --reviewer <name> [--model <id>] [--base <ref>] --from <file|->
  harness verdict check --require <name>[,<name>...] [--json]

record reads a reviewer's output (a file, or - for stdin), takes its LAST line that is
exactly \`VERDICT: <TOKEN>\` and writes <dir>/<branch-folder>/<reviewer>.json with the token, the
commit and a content fingerprint of the tree (every tracked and untracked, not ignored file).
The match is strict: the token is upper case (letters, digits, underscore), trailing spaces are
ignored, and \`VERDICT: merge\` or \`**VERDICT: MERGE**\` is not a verdict. Code fences and quotes
are not understood: a reviewer must end its output with the token line. No token is an error
and nothing is written. The reviewer is a plain name (letters, digits, dot, dash, underscore), case-insensitive: the file is
named from the lower-cased name.

check looks up each required reviewer's record for the current branch:
  passed   the token is an accepting one AND the record's commit and fingerprint equal the tree
  failed   the token is not accepting (HOLD, FAIL, ...), or the tree moved since (new commit, or
           the same commit with other file content), or the record is unusable
  blocked  no record, or no verdict directory is configured

Options:
  --reviewer <name>   record: who gave the verdict
  --model <id>        record: the model that reviewed (kept in the record)
  --base <ref>        record: the base the change was reviewed against (kept in the record)
  --from <file|->     record: the reviewer's output; - reads stdin
  --require <names>   check: comma separated reviewers that must all pass
  --dir <path>        The verdict directory (default: verdict.dir in the manifest). Relative to the
                      current directory; a manifest value must stay inside the repository. Keep it gitignored: a file in it that git lists would
                      change the fingerprint of the tree it judges.
  --repo <path>       The repository to fingerprint and read the manifest from (default: current directory)
  --json              check: print the result as JSON
  --help              Print this help

Manifest (.noctcore/harness.json): { "verdict": { "dir": ".verdicts", "accept": ["MERGE", "PASS"] } }
accept lists the tokens that pass (default MERGE and PASS).

Exit codes:
  0  record written, or every required reviewer passed
  1  record: no VERDICT token or a write failed; check: a reviewer failed
  2  a usage error, or (check) a reviewer is blocked; blocked wins over failed`;

function defaultInput(from: string, cwd: string): Buffer {
  return from === '-' ? readFileSync(0) : readFileSync(path.resolve(cwd, from));
}

function defaultBranch(repo: string): string {
  try {
    return execFileSync('git', ['symbolic-ref', '--short', '-q', 'HEAD'], {
      cwd: repo,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return 'HEAD';
  }
}

function defaultRead(absolutePath: string): string | null {
  try {
    return readFileSync(absolutePath, 'utf8');
  } catch {
    return null;
  }
}

interface Context {
  repo: string;
  dir: string | undefined;
  /** Why the manifest's `verdict.dir` cannot be used, when it cannot. */
  dirProblem: string | undefined;
  accept: readonly string[];
}

/** The repo, the store directory and the accepted tokens, or a usage error. */
function resolveContext(args: VerdictArgs, io: VerdictIO): Context | { error: string } {
  const repo = path.resolve(io.cwd, args.repo ?? '.');
  const config = loadVerdictConfig(repo, io.read ?? defaultRead, io.stderr);
  if ('error' in config) return config;
  if (args.dir !== undefined) {
    return {
      repo,
      dir: path.resolve(io.cwd, args.dir),
      dirProblem: undefined,
      accept: config.accept,
    };
  }
  if (config.dir === undefined) {
    return { repo, dir: undefined, dirProblem: undefined, accept: config.accept };
  }
  // A directory named by the manifest is repo content: it must stay inside the repo.
  const inside = contained(repo, config.dir);
  if ('error' in inside) {
    const atRoot = path.resolve(repo, config.dir) === repo;
    return {
      repo,
      dir: undefined,
      dirProblem: atRoot
        ? `verdict.dir ${JSON.stringify(config.dir)} in the manifest is the repository root itself; name a folder inside the repository`
        : `verdict.dir ${JSON.stringify(config.dir)} in the manifest is outside the repository`,
      accept: config.accept,
    };
  }
  return { repo, dir: inside.path, dirProblem: undefined, accept: config.accept };
}

function runRecord(args: VerdictArgs, io: VerdictIO): number {
  if (args.reviewer === undefined || args.from === undefined) {
    io.stderr('verdict record needs --reviewer <name> and --from <file|->');
    return 2;
  }
  const ctx = resolveContext(args, io);
  if ('error' in ctx) {
    io.stderr(`verdict: ${ctx.error}`);
    return 2;
  }
  if (ctx.dirProblem !== undefined) {
    io.stderr(`verdict: ${ctx.dirProblem}`);
    return 2;
  }
  if (ctx.dir === undefined) {
    io.stderr('verdict: no verdict directory; pass --dir or set verdict.dir in the manifest');
    return 2;
  }
  const branch = (io.branch ?? defaultBranch)(ctx.repo);
  const target = recordPath(ctx.dir, branch, args.reviewer);
  if ('error' in target) {
    io.stderr(`verdict: ${target.error}`);
    return 2;
  }

  let output: Buffer;
  try {
    output = (io.readInput ?? defaultInput)(args.from, io.cwd);
  } catch {
    io.stderr(`verdict: cannot read ${args.from}`);
    return 1;
  }
  const token = parseVerdict(output.toString('utf8'));
  if (token === null) {
    io.stderr('verdict: no line of the form `VERDICT: <TOKEN>` in the output; nothing recorded');
    return 1;
  }

  let tree: ITreeFingerprint;
  try {
    tree = (io.tree ?? treeFingerprint)(ctx.repo);
  } catch {
    io.stderr(`verdict: ${ctx.repo} is not a git repository`);
    return 1;
  }
  const record: IVerdictRecord = {
    schemaVersion: VERDICT_SCHEMA_VERSION,
    reviewer: args.reviewer,
    ...(args.model !== undefined ? { model: args.model } : {}),
    verdict: token,
    commit: tree.commit,
    fingerprint: tree.fingerprint,
    ...(args.base !== undefined ? { base: args.base } : {}),
    recordedAt: (io.now ?? (() => new Date()))().toISOString(),
    outputSha256: createHash('sha256').update(output).digest('hex'),
  };
  try {
    writeAtomic(target.path, serializeRecord(record));
  } catch {
    io.stderr(`verdict: cannot write ${target.path}`);
    return 1;
  }
  io.stdout(
    `verdict: ${args.reviewer} ${token} recorded for ${tree.commit.slice(0, 12)} (${target.path})`,
  );
  return 0;
}

function runCheck(args: VerdictArgs, io: VerdictIO): number {
  const required = (args.require ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
  if (required.length === 0) {
    io.stderr('verdict check needs --require <name>[,<name>...]');
    return 2;
  }
  const ctx = resolveContext(args, io);
  if ('error' in ctx) {
    io.stderr(`verdict: ${ctx.error}`);
    return 2;
  }

  let tree: ITreeFingerprint;
  try {
    tree = (io.tree ?? treeFingerprint)(ctx.repo);
  } catch {
    io.stderr(`verdict: ${ctx.repo} is not a git repository`);
    return 2;
  }
  const branch = (io.branch ?? defaultBranch)(ctx.repo);

  const results: IReviewerResult[] = required.map((reviewer) => {
    if (ctx.dirProblem !== undefined) {
      return { reviewer, status: 'blocked', reason: ctx.dirProblem };
    }
    if (ctx.dir === undefined) {
      return {
        reviewer,
        status: 'blocked',
        reason: 'no verdict directory (pass --dir or set verdict.dir in the manifest)',
      };
    }
    const target = recordPath(ctx.dir, branch, reviewer);
    if ('error' in target) return { reviewer, status: 'blocked', reason: target.error };
    const lookup: RecordLookup = readRecord(target.path);
    return judgeReviewer(reviewer, lookup, tree, ctx.accept);
  });

  const code = exitCodeFor(results);
  if (args.json) {
    io.stdout(
      JSON.stringify({
        status: code === 0 ? 'passed' : code === 1 ? 'failed' : 'blocked',
        commit: tree.commit,
        fingerprint: tree.fingerprint,
        reviewers: results,
      }),
    );
  } else {
    for (const r of results) io.stdout(`${r.status.padEnd(7)} ${r.reviewer}: ${r.reason}`);
  }
  return code;
}

/** Run `harness verdict ...`; `argv` is everything after the `verdict` token. */
export function runVerdictCli(argv: readonly string[], io: VerdictIO): number {
  const args = parseVerdictArgs(argv);
  if (args.help) {
    io.stdout(VERDICT_HELP);
    return 0;
  }
  if (args.problems.length > 0) {
    for (const problem of args.problems) io.stderr(`verdict: ${problem}`);
    io.stderr('usage: harness verdict <record|check> ...; see `harness verdict --help`');
    return 2;
  }
  if (args.action === 'record') return runRecord(args, io);
  if (args.action === 'check') return runCheck(args, io);
  io.stderr('usage: harness verdict <record|check> ...; see `harness verdict --help`');
  return 2;
}
