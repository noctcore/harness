import { afterAll, beforeEach, describe, expect, test } from 'bun:test';

import { evaluateBudget } from './budget.js';
import { type DiffBudgetResult, runDiffCli } from './cli.js';
import { lines, TestRepo } from './test-repo.js';

const repos: TestRepo[] = [];

/**
 * A repo whose `main` holds a base commit and whose `feature` branch is checked out. The
 * budget is read from the manifest committed at the merge base, so a `diff` key given here
 * goes into that base commit.
 */
function repoWithFeature(diff?: unknown): TestRepo {
  const repo = new TestRepo();
  repos.push(repo);
  repo.write('base.txt', 'base\n');
  if (diff !== undefined) {
    repo.write('.noctcore/harness.json', JSON.stringify({ checks: [], diff }));
  }
  repo.commit('chore(repo): base');
  repo.git('checkout', '-q', '-b', 'feature');
  return repo;
}

function run(repo: TestRepo, ...argv: string[]): { code: number; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const code = runDiffCli(['budget', '--dir', repo.dir, ...argv], {
    cwd: repo.dir,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  });
  return { code, out, err };
}

function runJson(repo: TestRepo, ...argv: string[]): { code: number; result: DiffBudgetResult } {
  const { code, out } = run(repo, '--json', ...argv);
  return { code, result: JSON.parse(out.join('\n')) as DiffBudgetResult };
}

afterAll(() => {
  for (const repo of repos) repo.remove();
});

describe('evaluateBudget', () => {
  const rows = [
    { path: 'a.ts', added: 6, removed: 4, binary: false },
    { path: 'img.png', added: 0, removed: 0, binary: true },
  ];

  test('equal to a limit passes, one over fails, lines and files separately', () => {
    const limits = (l: number | null, f: number | null) => ({
      maxChangedLines: l,
      maxChangedFiles: f,
    });
    expect(evaluateBudget(rows, limits(10, 2), []).status).toBe('passed');
    const lineOver = evaluateBudget(rows, limits(9, 2), []);
    expect(lineOver.status).toBe('failed');
    expect(lineOver.reasons).toEqual(['10 changed lines exceed the limit of 9']);
    const fileOver = evaluateBudget(rows, limits(10, 1), []);
    expect(fileOver.status).toBe('failed');
    expect(fileOver.reasons).toEqual(['2 changed files exceed the limit of 1']);
  });

  test('a binary row is one file and zero lines', () => {
    const result = evaluateBudget(rows, { maxChangedLines: null, maxChangedFiles: null }, []);
    expect(result.totals).toEqual({ lines: 10, files: 2 });
    expect(result.files.find((file) => file.binary)?.lines).toBe(0);
  });

  test('excluded rows are reported, not counted', () => {
    const result = evaluateBudget(rows, { maxChangedLines: 0, maxChangedFiles: 0 }, [
      'a.ts',
      '*.png',
    ]);
    expect(result.totals).toEqual({ lines: 0, files: 0 });
    expect(result.excluded.map((file) => file.path).sort()).toEqual(['a.ts', 'img.png']);
    expect(result.status).toBe('passed');
  });
});

describe('harness diff budget against a throwaway repo', () => {
  let repo: TestRepo;
  beforeEach(() => {
    repo = repoWithFeature();
  });

  test('under the limit passes (exit 0), equal passes, one over fails (exit 1)', () => {
    repo.write('a.txt', lines('x', 10));
    repo.commit();
    const under = runJson(repo, '--base', 'main', '--max-lines', '11');
    expect(under.code).toBe(0);
    expect(under.result.status).toBe('passed');
    expect(under.result.totals).toEqual({ lines: 10, files: 1 });
    expect(runJson(repo, '--base', 'main', '--max-lines', '10').code).toBe(0);
    const over = runJson(repo, '--base', 'main', '--max-lines', '9');
    expect(over.code).toBe(1);
    expect(over.result.status).toBe('failed');
    expect(over.result.reasons[0]).toContain('exceed the limit of 9');
  });

  test('files are limited separately from lines', () => {
    for (const name of ['a', 'b', 'c']) repo.write(`${name}.txt`, 'one\n');
    repo.commit();
    expect(runJson(repo, '--base', 'main', '--max-files', '3', '--max-lines', '1000').code).toBe(0);
    const over = runJson(repo, '--base', 'main', '--max-files', '2', '--max-lines', '1000');
    expect(over.code).toBe(1);
    expect(over.result.reasons).toEqual(['3 changed files exceed the limit of 2']);
  });

  test('a binary file counts one file and no lines', () => {
    repo.write('logo.bin', new Uint8Array([0, 1, 2, 0, 255, 0, 7]));
    repo.write('a.txt', lines('x', 3));
    repo.commit();
    const { result } = runJson(repo, '--base', 'main', '--max-lines', '100');
    expect(result.totals).toEqual({ lines: 3, files: 2 });
    expect(result.files.find((file) => file.path === 'logo.bin')).toMatchObject({
      binary: true,
      lines: 0,
    });
  });

  test('exclude globs report a row without counting it, at any depth', () => {
    const repo = repoWithFeature({
      budget: {
        maxChangedLines: 5,
        exclude: ['**/routeTree.gen.ts', 'apps/api/src/@generated/**', 'pnpm-lock.yaml'],
      },
    });
    repo.write('pnpm-lock.yaml', lines('lock', 500));
    repo.write('apps/web/routeTree.gen.ts', lines('gen', 300));
    repo.write('apps/api/src/@generated/schema.ts', lines('sch', 200));
    repo.write('src/real.ts', lines('r', 5));
    repo.commit();
    const { code, result } = runJson(repo, '--base', 'main');
    expect(code).toBe(0);
    expect(result.totals).toEqual({ lines: 5, files: 1 });
    expect(result.excluded.map((file) => file.path).sort()).toEqual([
      'apps/api/src/@generated/schema.ts',
      'apps/web/routeTree.gen.ts',
      'pnpm-lock.yaml',
    ]);
  });

  test('a rename is a delete plus an add', () => {
    const base = new TestRepo();
    repos.push(base);
    base.write('old.txt', lines('same', 20));
    base.commit('chore(repo): base');
    base.git('checkout', '-q', '-b', 'feature');
    base.git('mv', 'old.txt', 'new.txt');
    base.commit();
    const { result } = runJson(base, '--base', 'main', '--max-lines', '1000');
    expect(result.totals).toEqual({ lines: 40, files: 2 });
    expect(result.files.map((file) => file.path).sort()).toEqual(['new.txt', 'old.txt']);
  });

  test('measures from the merge base, not the tip of the base branch', () => {
    repo.write('mine.txt', lines('m', 4));
    repo.commit();
    repo.git('checkout', '-q', 'main');
    repo.write('theirs.txt', lines('t', 100));
    repo.commit('chore(repo): moved on');
    repo.git('checkout', '-q', 'feature');
    const { result } = runJson(repo, '--base', 'main', '--max-lines', '10');
    expect(result.totals).toEqual({ lines: 4, files: 1 });
    expect(result.mergeBase).toBe(repo.git('rev-parse', 'main~1'));
  });

  test('diff.base is never read, and --max-lines overrides the manifest', () => {
    const repo = repoWithFeature({ base: 'main', budget: { maxChangedLines: 3 } });
    repo.write('a.txt', lines('x', 10));
    repo.commit();
    const flagless = runJson(repo);
    expect(flagless.code).toBe(2);
    expect(flagless.result.reasons[0]).toContain('diff.base is never read');
    expect(runJson(repo, '--base', 'main').code).toBe(1);
    const overridden = runJson(repo, '--base', 'main', '--max-lines', '50');
    expect(overridden.code).toBe(0);
    expect(overridden.result.limits).toEqual({ maxChangedLines: 50, maxChangedFiles: null });
  });

  test('no budget configured is blocked with a reason, never a pass', () => {
    repo.write('a.txt', 'x\n');
    repo.commit();
    const flagless = runJson(repo, '--base', 'main');
    expect(flagless.code).toBe(2);
    expect(flagless.result.status).toBe('blocked');
    expect(flagless.result.reasons[0]).toContain('no diff budget is configured');
    const excludeOnly = repoWithFeature({ budget: { exclude: ['a.txt'] } });
    excludeOnly.write('a.txt', 'x\n');
    excludeOnly.commit();
    expect(runJson(excludeOnly, '--base', 'main').code).toBe(2);
  });

  test('no base is blocked', () => {
    const { code, result } = runJson(repo, '--max-lines', '10');
    expect(code).toBe(2);
    expect(result.reasons[0]).toContain('no base ref: pass --base <ref>');
  });

  test('a bad ref and a missing merge base are blocked', () => {
    expect(runJson(repo, '--base', 'no-such-ref', '--max-lines', '10')).toMatchObject({
      code: 2,
      result: { status: 'blocked' },
    });
    repo.git('checkout', '-q', '--orphan', 'unrelated');
    repo.write('z.txt', 'z\n');
    repo.commit('chore(repo): unrelated root');
    const { code, result } = runJson(repo, '--base', 'main', '--max-lines', '10');
    expect(code).toBe(2);
    expect(result.reasons[0]).toContain('no merge base');
  });

  test('a base that looks like an option is a revision, not a flag', () => {
    // Read as a flag, `merge-base --independent HEAD` would succeed; as a revision it does not exist.
    const { code, result } = runJson(repo, '--base=--independent', '--max-lines', '1');
    expect(code).toBe(2);
    expect(result.status).toBe('blocked');
  });

  test('an unreadable or malformed manifest is blocked', () => {
    const unreadable = new TestRepo();
    repos.push(unreadable);
    unreadable.write('.noctcore/harness.json', '{ not json');
    unreadable.commit('chore(repo): base');
    expect(runJson(unreadable, '--base', 'main', '--max-lines', '10').code).toBe(2);
    const bad = runJson(repoWithFeature({ budget: { maxChangedLines: -1 } }), '--base', 'main');
    expect(bad.code).toBe(2);
    expect(bad.result.reasons[0]).toContain('maxChangedLines');
  });

  test('usage errors exit 2 and never print JSON', () => {
    expect(run(repo, '--max-lines', 'many').code).toBe(2);
    expect(run(repo, '--base').code).toBe(2);
    expect(run(repo, '--bogus').code).toBe(2);
  });

  test('the table lists the top files and the totals', () => {
    repo.write('big.txt', lines('b', 7));
    repo.write('small.txt', lines('s', 2));
    repo.commit();
    const { code, out } = run(repo, '--base', 'main', '--max-lines', '20');
    expect(code).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('diff budget: passed');
    expect(text).toContain('changed lines: 9 (limit 20)');
    expect(text.indexOf('big.txt')).toBeLessThan(text.indexOf('small.txt'));
  });

  test('--help prints the usage and exits 0', () => {
    const { code, out } = run(repo, '--help');
    expect(code).toBe(0);
    expect(out.join('\n')).toContain('harness diff budget');
  });
});
