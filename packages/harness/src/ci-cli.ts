/**
 * `harness ci affected-base`: the ci helpers as a command a pipeline's first
 * job runs before anything is installed.
 *
 *   npx --yes --ignore-scripts @noctcore/harness@<exact> ci affected-base --workflow ci.yml
 *
 * The package has no runtime dependencies, so that line installs nothing but
 * the package itself and runs no lifecycle script, which keeps dependency
 * code away from a job that holds a token able to read CI data.
 *
 * This module is its own bundle (`dist/ci-cli.js`). `cli.ts` loads it with a
 * dynamic import only for the `ci` command, so it is the only built file that
 * may make a network call: the GitHub lookup in `ci/github-runs.ts`.
 *
 * Every failure (no token, an HTTP error, a timeout, a sha this clone cannot
 * reach, a diff git cannot list) is already a decision: run everything. The
 * reason is printed and the exit code is 0. Only a usage error (a missing
 * `--workflow`, a malformed variable name) exits 2, since that is a broken
 * pipeline, not a failed lookup.
 */
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import {
  affectedBaseFrom,
  affectedEnvLines,
  type BaseDecision,
  chooseBase,
  DEFAULT_WORKSPACE_ROOTS,
} from './ci/affected-base.js';
import { commitRange, type ICommitRange } from './ci/commit-range.js';
import { type ICiGitDeps, nodeCiGitDeps, nodeIsWorkspace } from './ci/git.js';
import { DEFAULT_LOOKUP_TIMEOUT_MS, type FetchLike, lastGreenPushSha } from './ci/github-runs.js';

/** The side-effecting surface of the `ci` command, real or faked in tests. */
export interface CiCliIO {
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  /** Append text to a file (`GITHUB_ENV`, `GITHUB_OUTPUT`). */
  append: (absolutePath: string, text: string) => void;
  /** Read a whole file, or null when it cannot be read (the event payload). */
  read: (absolutePath: string) => string | null;
  fetch: FetchLike;
  /** The git questions, asked in `dir`. */
  git: (dir: string) => Pick<ICiGitDeps, 'changedFiles' | 'isAncestor'>;
  /** Whether a repo-relative folder under `dir` is a workspace. */
  isWorkspace: (dir: string) => (folder: string) => boolean;
}

const HELP = `harness ci affected-base: decide the base a CI run diffs against, before any install

Usage:
  harness ci affected-base --workflow <file> [options]

Reads GITHUB_EVENT_NAME, GITHUB_REPOSITORY, GITHUB_REF_NAME and GITHUB_TOKEN
(a token with actions: read), plus PR_BASE_SHA, PR_HEAD_SHA and PUSH_BEFORE_SHA,
each falling back to the event payload at GITHUB_EVENT_PATH when unset.
Appends the env lines to GITHUB_ENV and the outputs to GITHUB_OUTPUT when set.

Options:
  --workflow <file>        The workflow whose last successful push run is the base
                           (its file name, such as ci.yml, or its numeric id). Required.
  --workspace-root <dir>   A folder whose direct children are workspaces. Repeat it or
                           separate with commas (default: ${DEFAULT_WORKSPACE_ROOTS.join(',')}).
  --dir <path>             The checkout to ask git in (default: current directory)
  --base-var <name>        Env variable for the base sha (default: TURBO_SCM_BASE)
  --flag-var <name>        Env variable for the filter flag (default: TURBO_AFFECTED)
  --flag-value <value>     The flag on a filtered run (default: --affected)
  --base-output <name>     Output for the base sha (default: base)
  --flag-output <name>     Output for the filter flag (default: flag)
  --from-output <name>     Output for the first commit of the lint range (default: commit-from)
  --to-output <name>       Output for the last commit of the lint range (default: commit-to)
  --timeout-ms <ms>        How long the GitHub lookup may take (default: ${String(DEFAULT_LOOKUP_TIMEOUT_MS)})
  --help                   Print this help and exit

Exit codes:
  0  a decision was written; every failure is a full run, and the reason is printed
  2  a usage error`;

interface CiArgs {
  readonly workflow: string;
  readonly workspaceRoots: readonly string[];
  readonly dir: string;
  readonly baseVar: string;
  readonly flagVar: string;
  readonly flagValue: string;
  readonly baseOutput: string;
  readonly flagOutput: string;
  readonly fromOutput: string;
  readonly toOutput: string;
  readonly timeoutMs: number;
}

type Parsed = { readonly help: true } | { readonly error: string } | { readonly args: CiArgs };

/** A variable or output name: nothing that could start a new line or a new assignment. */
const NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/u;
const SHA = /^[0-9a-f]{40}$/u;

const VALUE_FLAGS = [
  '--workflow',
  '--workspace-root',
  '--dir',
  '--base-var',
  '--flag-var',
  '--flag-value',
  '--base-output',
  '--flag-output',
  '--from-output',
  '--to-output',
  '--timeout-ms',
] as const;
type ValueFlag = (typeof VALUE_FLAGS)[number];

function isValueFlag(flag: string): flag is ValueFlag {
  return (VALUE_FLAGS as readonly string[]).includes(flag);
}

/** Split `--flag value` and `--flag=value` into pairs; anything else is a positional or an error. */
function parseCiArgs(argv: readonly string[], cwd: string): Parsed {
  const values = new Map<ValueFlag, string[]>();
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--help' || arg === '-h') return { help: true };
    if (!arg.startsWith('-')) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (!isValueFlag(flag)) return { error: `unknown option ${flag}` };
    let value: string | undefined;
    if (eq === -1) {
      value = argv[i + 1];
      i += 1;
    } else {
      value = arg.slice(eq + 1);
    }
    if (value === undefined) return { error: `${flag} needs a value` };
    values.set(flag, [...(values.get(flag) ?? []), value]);
  }

  if (positionals.length === 0) return { error: 'name a ci command: affected-base' };
  if (positionals[0] !== 'affected-base' || positionals.length > 1) {
    return { error: `unknown ci command: ${positionals.join(' ')}` };
  }

  const last = (flag: ValueFlag, fallback: string): string => values.get(flag)?.at(-1) ?? fallback;
  const workflow = last('--workflow', '');
  if (workflow === '')
    return { error: '--workflow is required (the workflow file name, such as ci.yml)' };

  const roots = (values.get('--workspace-root') ?? [])
    .flatMap((value) => value.split(','))
    .map((root) => root.trim())
    .filter((root) => root !== '');

  const timeoutText = last('--timeout-ms', String(DEFAULT_LOOKUP_TIMEOUT_MS));
  const timeoutMs = Number(timeoutText);
  if (!/^[0-9]+$/u.test(timeoutText) || timeoutMs <= 0) {
    return {
      error: `--timeout-ms must be a positive whole number of milliseconds, not ${timeoutText}`,
    };
  }

  const args: CiArgs = {
    workflow,
    workspaceRoots: roots.length > 0 ? roots : DEFAULT_WORKSPACE_ROOTS,
    dir: path.resolve(cwd, last('--dir', '.')),
    baseVar: last('--base-var', 'TURBO_SCM_BASE'),
    flagVar: last('--flag-var', 'TURBO_AFFECTED'),
    flagValue: last('--flag-value', '--affected'),
    baseOutput: last('--base-output', 'base'),
    flagOutput: last('--flag-output', 'flag'),
    fromOutput: last('--from-output', 'commit-from'),
    toOutput: last('--to-output', 'commit-to'),
    timeoutMs,
  };
  for (const [flag, name] of [
    ['--base-var', args.baseVar],
    ['--flag-var', args.flagVar],
    ['--base-output', args.baseOutput],
    ['--flag-output', args.flagOutput],
    ['--from-output', args.fromOutput],
    ['--to-output', args.toOutput],
  ] as const) {
    if (!NAME.test(name))
      return { error: `${flag} ${JSON.stringify(name)} is not a variable name` };
  }
  if (/[\r\n]/u.test(args.flagValue)) return { error: '--flag-value must be one line' };
  return { args };
}

/** The pull request and push shas, from the env when set, else from the event payload. */
function eventShas(io: CiCliIO): { prBaseSha: string; prHeadSha: string; before: string } {
  let payload: {
    pull_request?: { base?: { sha?: unknown }; head?: { sha?: unknown } };
    before?: unknown;
  } = {};
  const payloadPath = io.env.GITHUB_EVENT_PATH ?? '';
  if (payloadPath !== '') {
    const raw = io.read(payloadPath);
    try {
      payload = raw === null ? {} : (JSON.parse(raw) as typeof payload);
    } catch {
      // An unreadable payload is an absent one: each sha falls back to '' and the decision says why.
      payload = {};
    }
  }
  const text = (value: unknown): string => (typeof value === 'string' ? value : '');
  const pick = (name: string, fallback: unknown): string => {
    const fromEnv = io.env[name] ?? '';
    return fromEnv !== '' ? fromEnv : text(fallback);
  };
  return {
    prBaseSha: pick('PR_BASE_SHA', payload?.pull_request?.base?.sha),
    prHeadSha: pick('PR_HEAD_SHA', payload?.pull_request?.head?.sha),
    before: pick('PUSH_BEFORE_SHA', payload?.before),
  };
}

/** The `GITHUB_OUTPUT` lines: the same base and flag as the env lines, plus the lint range. */
export function affectedOutputLines(
  decision: BaseDecision,
  range: Pick<ICommitRange, 'from' | 'to'>,
  names: Pick<CiArgs, 'baseOutput' | 'flagOutput' | 'fromOutput' | 'toOutput' | 'flagValue'>,
): string[] {
  const affected = decision.kind === 'affected';
  return [
    `${names.baseOutput}=${affected ? decision.base : ''}`,
    `${names.flagOutput}=${affected ? names.flagValue : ''}`,
    `${names.fromOutput}=${range.from}`,
    `${names.toOutput}=${range.to}`,
  ];
}

async function affectedBase(args: CiArgs, io: CiCliIO): Promise<number> {
  const token = io.env.GITHUB_TOKEN ?? '';
  // Belt and braces: no printed line may carry the token, whatever an error message holds.
  // Every printed line stays one line: a raw CR or LF (from a path, a ref or an error) would start
  // a new log line that a CI runner can read as a workflow command such as `::error::`.
  const redact = (line: string): string =>
    (token === '' ? line : line.split(token).join('***'))
      .replace(/\r/gu, '\\r')
      .replace(/\n/gu, '\\n');
  const say = (line: string): void => io.stdout(redact(line));
  const warn = (line: string): void => io.stderr(redact(line));

  const shas = eventShas(io);
  const input = {
    event: io.env.GITHUB_EVENT_NAME ?? '',
    prBaseSha: shas.prBaseSha,
    before: shas.before,
  };
  const git = io.git(args.dir);
  const deps = {
    lastGreenPushSha: () =>
      lastGreenPushSha(
        {
          repo: io.env.GITHUB_REPOSITORY ?? '',
          branch: io.env.GITHUB_REF_NAME ?? '',
          workflow: args.workflow,
          token,
          timeoutMs: args.timeoutMs,
        },
        io.fetch,
      ),
    isAncestor: (sha: string) => SHA.test(sha) && git.isAncestor(sha),
    changedFiles: git.changedFiles,
    isWorkspace: io.isWorkspace(args.dir),
  };

  const chosen = await chooseBase(input, deps);
  const decision = affectedBaseFrom(chosen, deps, { workspaceRoots: args.workspaceRoots });
  const range = commitRange({ ...input, prHeadSha: shas.prHeadSha }, chosen, deps.isAncestor);
  const envLines = affectedEnvLines(decision, args);
  const outputLines = affectedOutputLines(decision, range, args);

  say(`affected base: ${decision.reason}`);
  for (const line of envLines) say(`  ${line}`);
  say(`commit range: ${range.from}..${range.to} (${range.reason})`);

  for (const [variable, lines] of [
    ['GITHUB_ENV', envLines],
    ['GITHUB_OUTPUT', outputLines],
  ] as const) {
    const target = io.env[variable] ?? '';
    if (target === '') continue;
    try {
      io.append(target, `${lines.join('\n')}\n`);
    } catch (error) {
      // Unwritten lines read as empty downstream, which is a full run: still safe, so still exit 0.
      warn(
        `could not write ${variable} (${error instanceof Error ? error.message : String(error)}): later steps run everything`,
      );
    }
  }
  return 0;
}

/** The real IO: the process env, `node:fs`, the global `fetch` and git in a child process. */
export function nodeCiIO(): CiCliIO {
  return {
    cwd: process.cwd(),
    env: process.env,
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
    append: (absolutePath, text) => appendFileSync(absolutePath, text, 'utf8'),
    read: (absolutePath) => {
      try {
        return readFileSync(absolutePath, 'utf8');
      } catch {
        return null;
      }
    },
    fetch: (url, init) => fetch(url, init),
    git: nodeCiGitDeps,
    isWorkspace: nodeIsWorkspace,
  };
}

/**
 * Run `harness ci <command>`; `argv` is everything after `ci`. Returns the
 * exit code and never exits. `overrides` replaces parts of the real IO.
 */
export async function runCiCli(
  argv: readonly string[],
  overrides: Partial<CiCliIO> = {},
): Promise<number> {
  const io: CiCliIO = { ...nodeCiIO(), ...overrides };
  const parsed = parseCiArgs(argv, io.cwd);
  if ('help' in parsed) {
    io.stdout(HELP);
    return 0;
  }
  if ('error' in parsed) {
    io.stderr(`harness ci: ${parsed.error}. Run \`harness ci --help\`.`);
    return 2;
  }
  return affectedBase(parsed.args, io);
}
