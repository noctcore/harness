import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'bun:test';

import {
  affectedBaseFrom,
  affectedEnvLines,
  chooseBase,
  commitRange,
  type IBaseDeps,
} from './ci.js';
import type { FetchLike } from './ci/github-runs.js';
import { affectedOutputLines, type CiCliIO, nodeCiIO, runCiCli } from './ci-cli.js';

const GREEN = 'a'.repeat(40);
const BEFORE = 'b'.repeat(40);
const PR_BASE = 'c'.repeat(40);
const PR_HEAD = 'e'.repeat(40);
const TOKEN = 'ghs_superSecretToken987';
const WORKSPACES = new Set(['apps/web', 'packages/ui', 'libs/core']);

interface Run {
  io: Partial<CiCliIO>;
  out: string[];
  err: string[];
  files: Map<string, string>;
  fetches: { url: string; authorization: string | undefined }[];
}

interface Setup {
  env?: Record<string, string>;
  fetch?: FetchLike;
  ancestors?: readonly string[];
  changed?: readonly string[] | null;
  read?: (p: string) => string | null;
  append?: CiCliIO['append'];
}

const PUSH_ENV = {
  GITHUB_EVENT_NAME: 'push',
  GITHUB_REPOSITORY: 'acme/app',
  GITHUB_REF_NAME: 'main',
  GITHUB_TOKEN: TOKEN,
  PUSH_BEFORE_SHA: BEFORE,
  GITHUB_ENV: '/gh/env',
  GITHUB_OUTPUT: '/gh/output',
};

const PR_ENV = {
  GITHUB_EVENT_NAME: 'pull_request',
  PR_BASE_SHA: PR_BASE,
  PR_HEAD_SHA: PR_HEAD,
  GITHUB_ENV: '/gh/env',
  GITHUB_OUTPUT: '/gh/output',
};

function greenRun(sha: string): FetchLike {
  return () =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ workflow_runs: [{ head_sha: sha }] }),
    });
}

function setup(options: Setup = {}): Run {
  const out: string[] = [];
  const err: string[] = [];
  const files = new Map<string, string>();
  const fetches: Run['fetches'] = [];
  const fetchFn = options.fetch ?? greenRun(GREEN);
  const ancestors = new Set(options.ancestors ?? [GREEN, BEFORE, PR_BASE]);
  const io: Partial<CiCliIO> = {
    cwd: '/repo',
    env: options.env ?? PUSH_ENV,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    append:
      options.append ??
      ((p, text) => {
        files.set(p, (files.get(p) ?? '') + text);
      }),
    read: options.read ?? (() => null),
    fetch: (url, init) => {
      fetches.push({ url, authorization: init.headers.authorization });
      return fetchFn(url, init);
    },
    git: () => ({
      isAncestor: (sha) => ancestors.has(sha),
      changedFiles: () =>
        options.changed === undefined ? ['apps/web/src/main.tsx'] : options.changed,
    }),
    isWorkspace: () => (dir) => WORKSPACES.has(dir),
  };
  return { io, out, err, files, fetches };
}

function lines(run: Run, file: string): string[] {
  return (run.files.get(file) ?? '').split('\n').filter((line) => line !== '');
}

const WORKFLOW = ['affected-base', '--workflow', 'ci.yml'];

describe('runCiCli usage', () => {
  test('--help prints the ci help and exits 0', async () => {
    const run = setup();
    expect(await runCiCli(['affected-base', '--help'], run.io)).toBe(0);
    expect(run.out.join('\n')).toContain('harness ci affected-base --workflow <file>');
  });

  test.each([
    [[], 'name a ci command: affected-base'],
    [['other'], 'unknown ci command: other'],
    [['affected-base', 'extra', '--workflow', 'ci.yml'], 'unknown ci command: affected-base extra'],
    [['affected-base'], '--workflow is required'],
    [['affected-base', '--workflow', 'ci.yml', '--bogus', 'x'], 'unknown option --bogus'],
    [['affected-base', '--workflow'], '--workflow needs a value'],
    [[...WORKFLOW, '--base-var', 'A=B'], '--base-var "A=B" is not a variable name'],
    [[...WORKFLOW, '--to-output=x\ny'], '--to-output "x\\ny" is not a variable name'],
    [[...WORKFLOW, '--flag-value', 'a\nb'], '--flag-value must be one line'],
    [[...WORKFLOW, '--timeout-ms', '0'], '--timeout-ms must be a positive whole number'],
    [[...WORKFLOW, '--timeout-ms', '1.5'], '--timeout-ms must be a positive whole number'],
  ])('%j is a usage error (exit 2)', async (argv, message) => {
    const run = setup();
    expect(await runCiCli(argv, run.io)).toBe(2);
    expect(run.err.join('\n')).toContain(message);
    expect(run.files.size).toBe(0);
    expect(run.fetches).toHaveLength(0);
  });
});

describe('runCiCli affected-base on push', () => {
  test('diffs against the last green push run and writes env and output lines', async () => {
    const run = setup();
    expect(await runCiCli(WORKFLOW, run.io)).toBe(0);
    expect(lines(run, '/gh/env')).toEqual([`TURBO_SCM_BASE=${GREEN}`, 'TURBO_AFFECTED=--affected']);
    expect(lines(run, '/gh/output')).toEqual([
      `base=${GREEN}`,
      'flag=--affected',
      `commit-from=${GREEN}`,
      'commit-to=HEAD',
    ]);
    expect(run.fetches).toHaveLength(1);
    expect(run.fetches[0]?.url).toBe(
      'https://api.github.com/repos/acme/app/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=1',
    );
    expect(run.out[0]).toContain("push: diffing against the last successful push run's head");
    expect(run.out.join('\n')).toContain(`commit range: ${GREEN}..HEAD`);
  });

  test('takes the variable and output names, the flag value and the workspace roots from flags', async () => {
    const run = setup({ changed: ['libs/core/a.ts'] });
    const argv = [
      'affected-base',
      '--workflow=build.yaml',
      '--workspace-root',
      'libs',
      '--workspace-root=apps,packages',
      '--base-var',
      'NX_BASE',
      '--flag-var',
      'NX_FLAG',
      '--flag-value',
      '--base=x',
      '--base-output',
      'scm-base',
      '--flag-output',
      'affected',
      '--from-output',
      'from',
      '--to-output',
      'to',
    ];
    expect(await runCiCli(argv, run.io)).toBe(0);
    expect(lines(run, '/gh/env')).toEqual([`NX_BASE=${GREEN}`, 'NX_FLAG=--base=x']);
    expect(lines(run, '/gh/output')).toEqual([
      `scm-base=${GREEN}`,
      'affected=--base=x',
      `from=${GREEN}`,
      'to=HEAD',
    ]);
    expect(run.fetches[0]?.url).toContain('/actions/workflows/build.yaml/runs?');
  });

  test('a change outside the default workspace roots runs everything', async () => {
    const run = setup({ changed: ['libs/core/a.ts'] });
    expect(await runCiCli(WORKFLOW, run.io)).toBe(0);
    expect(lines(run, '/gh/env')).toEqual(['TURBO_SCM_BASE=', 'TURBO_AFFECTED=']);
    expect(run.out[0]).toContain('changes outside the workspaces (apps/*, packages/*)');
  });

  test.each(['../..', 'acme/..', '../users', './x'])(
    'a repository of %j is refused: a full run, no request, exit 0',
    async (repo) => {
      const run = setup({ env: { ...PUSH_ENV, GITHUB_REPOSITORY: repo } });
      expect(await runCiCli(WORKFLOW, run.io)).toBe(0);
      expect(run.fetches).toHaveLength(0);
      expect(run.out[0]).toContain('is not owner/name');
      expect(lines(run, '/gh/env')).toEqual(['TURBO_SCM_BASE=', 'TURBO_AFFECTED=']);
    },
  );

  test('a file name with a newline and :: cannot inject a workflow command', async () => {
    const evil = 'x\n::error::pwned\r\n::stop-commands::token';
    const run = setup({ changed: [evil, 'turbo.json'] });
    expect(await runCiCli(WORKFLOW, run.io)).toBe(0);
    const printed = [...run.out, ...run.err].join('\n').split(/\r?\n|\r/u);
    expect(printed.filter((line) => line.startsWith('::'))).toEqual([]);
    expect(run.out[0]).toContain('"x\\n::error::pwned\\r\\n::stop-commands::token"');
    expect(lines(run, '/gh/env')).toEqual(['TURBO_SCM_BASE=', 'TURBO_AFFECTED=']);
  });

  test('a raw newline anywhere in a printed line is escaped', async () => {
    const leaky: FetchLike = () => Promise.reject(new Error('boom\n::error::x'));
    const run = setup({ fetch: leaky });
    expect(await runCiCli(WORKFLOW, run.io)).toBe(0);
    expect(run.out[0]).toContain('boom\\n::error::x');
    expect(run.out.every((line) => !/[\r\n]/u.test(line))).toBe(true);
  });

  test('no token: a full run, the reason printed, no request, exit 0', async () => {
    const run = setup({ env: { ...PUSH_ENV, GITHUB_TOKEN: '' } });
    expect(await runCiCli(WORKFLOW, run.io)).toBe(0);
    expect(run.fetches).toHaveLength(0);
    expect(run.out[0]).toBe(
      'affected base: could not look up the last successful push run (the token is not set): running everything',
    );
    expect(lines(run, '/gh/env')).toEqual(['TURBO_SCM_BASE=', 'TURBO_AFFECTED=']);
    // The commit range still reads the pushed range.
    expect(lines(run, '/gh/output')).toEqual([
      'base=',
      'flag=',
      `commit-from=${BEFORE}`,
      'commit-to=HEAD',
    ]);
  });

  test('an HTTP error: a full run, exit 0', async () => {
    const forbidden: FetchLike = () =>
      Promise.resolve({ ok: false, status: 403, json: () => Promise.resolve({}) });
    const run = setup({ fetch: forbidden });
    expect(await runCiCli(WORKFLOW, run.io)).toBe(0);
    expect(run.out[0]).toContain('(HTTP 403 from the workflow runs API): running everything');
    expect(lines(run, '/gh/output').slice(0, 2)).toEqual(['base=', 'flag=']);
  });

  test('a timeout: a full run, exit 0', async () => {
    const hanging: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
      });
    const run = setup({ fetch: hanging });
    expect(await runCiCli([...WORKFLOW, '--timeout-ms', '20'], run.io)).toBe(0);
    expect(run.out[0]).toContain('did not answer within 20 ms');
    expect(lines(run, '/gh/env')).toEqual(['TURBO_SCM_BASE=', 'TURBO_AFFECTED=']);
  });

  test('an unreachable green sha (a force push): a full run, exit 0', async () => {
    const run = setup({ ancestors: [BEFORE] });
    expect(await runCiCli(WORKFLOW, run.io)).toBe(0);
    expect(run.out[0]).toContain(`head ${GREEN} is not an ancestor of HEAD`);
    expect(lines(run, '/gh/output')).toEqual([
      'base=',
      'flag=',
      `commit-from=${BEFORE}`,
      'commit-to=HEAD',
    ]);
  });

  test('a diff git cannot list: a full run, exit 0', async () => {
    const run = setup({ changed: null });
    expect(await runCiCli(WORKFLOW, run.io)).toBe(0);
    expect(run.out[0]).toContain(`could not list the files changed since ${GREEN}`);
    // The commit range still starts from the proven base.
    expect(lines(run, '/gh/output')).toEqual([
      'base=',
      'flag=',
      `commit-from=${GREEN}`,
      'commit-to=HEAD',
    ]);
  });

  test('never prints the token, even when an error message carries it', async () => {
    const leaky: FetchLike = () => Promise.reject(new Error(`bad header Bearer ${TOKEN}`));
    const run = setup({ fetch: leaky });
    expect(await runCiCli(WORKFLOW, run.io)).toBe(0);
    const printed = [...run.out, ...run.err, ...run.files.values()].join('\n');
    expect(printed).not.toContain(TOKEN);
    expect(printed).toContain('bad header Bearer ***');
    expect(run.fetches[0]?.url).not.toContain(TOKEN);
    expect(run.fetches[0]?.authorization).toBe(`Bearer ${TOKEN}`);
  });

  test('a write that fails is printed and still exits 0', async () => {
    const run = setup({
      append: () => {
        throw new Error(`EACCES ${TOKEN}`);
      },
    });
    expect(await runCiCli(WORKFLOW, run.io)).toBe(0);
    expect(run.err).toEqual([
      'could not write GITHUB_ENV (EACCES ***): later steps run everything',
      'could not write GITHUB_OUTPUT (EACCES ***): later steps run everything',
    ]);
    const odd = setup({
      append: () => {
        throw 'disk full';
      },
    });
    expect(await runCiCli(WORKFLOW, odd.io)).toBe(0);
    expect(odd.err[0]).toBe('could not write GITHUB_ENV (disk full): later steps run everything');
  });

  test('writes nothing when GITHUB_ENV and GITHUB_OUTPUT are unset, and prints the decision', async () => {
    const run = setup({ env: { ...PUSH_ENV, GITHUB_ENV: '', GITHUB_OUTPUT: '' } });
    expect(await runCiCli(WORKFLOW, run.io)).toBe(0);
    expect(run.files.size).toBe(0);
    expect(run.out).toContain(`  TURBO_SCM_BASE=${GREEN}`);
  });
});

describe('runCiCli affected-base on other events', () => {
  test('pull_request: base to head, no request', async () => {
    const run = setup({ env: PR_ENV });
    expect(await runCiCli(WORKFLOW, run.io)).toBe(0);
    expect(run.fetches).toHaveLength(0);
    expect(lines(run, '/gh/output')).toEqual([
      `base=${PR_BASE}`,
      'flag=--affected',
      `commit-from=${PR_BASE}`,
      `commit-to=${PR_HEAD}`,
    ]);
  });

  test('reads the shas from the event payload when the env does not set them', async () => {
    const payload = JSON.stringify({
      pull_request: { base: { sha: PR_BASE }, head: { sha: PR_HEAD } },
    });
    const run = setup({
      env: {
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: '/gh/event.json',
        GITHUB_OUTPUT: '/gh/output',
      },
      read: (p) => (p === '/gh/event.json' ? payload : null),
    });
    expect(await runCiCli(WORKFLOW, run.io)).toBe(0);
    expect(lines(run, '/gh/output')).toEqual([
      `base=${PR_BASE}`,
      'flag=--affected',
      `commit-from=${PR_BASE}`,
      `commit-to=${PR_HEAD}`,
    ]);
  });

  test('the push payload gives the previous tip', async () => {
    const run = setup({
      env: {
        ...PUSH_ENV,
        PUSH_BEFORE_SHA: '',
        GITHUB_TOKEN: '',
        GITHUB_EVENT_PATH: '/gh/event.json',
      },
      read: () => JSON.stringify({ before: BEFORE }),
    });
    expect(await runCiCli(WORKFLOW, run.io)).toBe(0);
    expect(lines(run, '/gh/output')).toContain(`commit-from=${BEFORE}`);
  });

  test.each([
    ['not JSON', '{nope'],
    ['missing', null],
  ])('a payload that is %s reads as no shas: a full run', async (_label, body) => {
    const run = setup({
      env: {
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: '/gh/event.json',
        GITHUB_OUTPUT: '/gh/output',
      },
      read: () => body,
    });
    expect(await runCiCli(WORKFLOW, run.io)).toBe(0);
    expect(run.out[0]).toContain('pull request without a readable base sha: running everything');
    expect(lines(run, '/gh/output')).toEqual([
      'base=',
      'flag=',
      'commit-from=HEAD^1',
      'commit-to=HEAD^2',
    ]);
  });

  test('workflow_dispatch and an unknown event run everything', async () => {
    for (const event of ['workflow_dispatch', '']) {
      const run = setup({ env: { GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: '/gh/output' } });
      expect(await runCiCli(WORKFLOW, run.io)).toBe(0);
      expect(lines(run, '/gh/output')).toEqual([
        'base=',
        'flag=',
        'commit-from=HEAD~1',
        'commit-to=HEAD',
      ]);
    }
  });
});

describe('the outputs match affectedEnvLines and commitRange for the same inputs', () => {
  const cases: { name: string; env: Record<string, string>; setup: Setup }[] = [
    { name: 'push, green base', env: PUSH_ENV, setup: {} },
    { name: 'push, outside change', env: PUSH_ENV, setup: { changed: ['turbo.json'] } },
    { name: 'push, no token', env: { ...PUSH_ENV, GITHUB_TOKEN: '' }, setup: {} },
    { name: 'push, unreachable', env: PUSH_ENV, setup: { ancestors: [] } },
    { name: 'pull request', env: PR_ENV, setup: {} },
    { name: 'dispatch', env: { GITHUB_EVENT_NAME: 'workflow_dispatch' }, setup: {} },
  ];

  test.each(cases)('$name', async ({ env, setup: options }) => {
    const run = setup({
      ...options,
      env: { ...env, GITHUB_ENV: '/gh/env', GITHUB_OUTPUT: '/gh/output' },
    });
    expect(await runCiCli(WORKFLOW, run.io)).toBe(0);

    const ancestors = new Set(options.ancestors ?? [GREEN, BEFORE, PR_BASE]);
    const deps: IBaseDeps = {
      lastGreenPushSha: () =>
        env.GITHUB_TOKEN
          ? Promise.resolve(GREEN)
          : Promise.reject(new Error('the token is not set')),
      isAncestor: (sha) => ancestors.has(sha),
      changedFiles: () =>
        options.changed === undefined ? ['apps/web/src/main.tsx'] : options.changed,
      isWorkspace: (dir) => WORKSPACES.has(dir),
    };
    const input = {
      event: env.GITHUB_EVENT_NAME ?? '',
      prBaseSha: env.PR_BASE_SHA ?? '',
      before: env.PUSH_BEFORE_SHA ?? '',
    };
    const chosen = await chooseBase(input, deps);
    const decision = affectedBaseFrom(chosen, deps);
    const range = commitRange(
      { ...input, prHeadSha: env.PR_HEAD_SHA ?? '' },
      chosen,
      deps.isAncestor,
    );

    expect(lines(run, '/gh/env')).toEqual(affectedEnvLines(decision));
    expect(lines(run, '/gh/output')).toEqual(
      affectedOutputLines(decision, range, {
        baseOutput: 'base',
        flagOutput: 'flag',
        fromOutput: 'commit-from',
        toOutput: 'commit-to',
        flagValue: '--affected',
      }),
    );
    const outputs = lines(run, '/gh/output');
    expect(outputs[2]).toBe(`commit-from=${range.from}`);
    expect(outputs[3]).toBe(`commit-to=${range.to}`);
    expect(outputs[0]).toBe(`base=${decision.kind === 'affected' ? decision.base : ''}`);
  });
});

describe('nodeCiIO', () => {
  test('reads the process env and files, and returns null for a missing file', () => {
    const io = nodeCiIO();
    expect(io.env).toBe(process.env);
    expect(io.read(fileURLToPath(new URL('../package.json', import.meta.url)))).toContain(
      '@noctcore/harness',
    );
    expect(io.read('/definitely/not/here.json')).toBeNull();
  });

  test('appends to a file, writes lines, and fetches with the global fetch (a data: URL, no network)', async () => {
    const io = nodeCiIO();
    const dir = mkdtempSync(join(tmpdir(), 'harness-ci-io-'));
    try {
      const file = join(dir, 'env');
      io.append(file, 'A=1\n');
      io.append(file, 'B=2\n');
      expect(readFileSync(file, 'utf8')).toBe('A=1\nB=2\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    io.stdout('ci io stdout line');
    io.stderr('ci io stderr line');
    const response = await io.fetch('data:application/json,{"workflow_runs":[]}', {
      method: 'GET',
      headers: {},
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
    expect(response.ok).toBe(true);
    expect(await response.json()).toEqual({ workflow_runs: [] });
  });
});
