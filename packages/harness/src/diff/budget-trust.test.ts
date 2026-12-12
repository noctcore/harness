import { afterAll, describe, expect, test } from 'bun:test';

import { type DiffBudgetResult, runDiffCli } from './cli.js';
import { lines, TestRepo } from './test-repo.js';

/*
 * The branch under measure owns its working tree and its own commits, so neither may decide
 * what `diff budget` measures or allows: the budget comes from the manifest committed at the
 * merge base, and the base ref only from `--base`.
 */

const repos: TestRepo[] = [];
afterAll(() => {
  for (const repo of repos) repo.remove();
});

const MANIFEST = '.noctcore/harness.json';

function manifestText(diff: unknown): string {
  return JSON.stringify({ checks: [], diff });
}

/** `main` holds `base.txt` and, when given, a committed manifest; `feature` is checked out. */
function repoWithBase(diff?: unknown): TestRepo {
  const repo = new TestRepo();
  repos.push(repo);
  repo.write('base.txt', 'base\n');
  if (diff !== undefined) repo.write(MANIFEST, manifestText(diff));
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

describe('a branch cannot change what diff budget measures or allows', () => {
  test('raising its own limits in a commit changes nothing: the merge-base limits apply', () => {
    const repo = repoWithBase({ budget: { maxChangedLines: 5, maxChangedFiles: 1 } });
    repo.write('a.txt', lines('a', 20));
    repo.write('b.txt', lines('b', 20));
    repo.write(
      MANIFEST,
      manifestText({ budget: { maxChangedLines: 10000, maxChangedFiles: 100 } }),
    );
    repo.commit();
    const { code, result } = runJson(repo, '--base', 'main');
    expect(code).toBe(1);
    expect(result.status).toBe('failed');
    expect(result.budgetSource).toBe('merge-base');
    expect(result.limits).toEqual({ maxChangedLines: 5, maxChangedFiles: 1 });
  });

  test('adding an exclude in a commit changes nothing: the file is still counted', () => {
    const repo = repoWithBase({ budget: { maxChangedLines: 5 } });
    repo.write('big.txt', lines('x', 50));
    repo.write(MANIFEST, manifestText({ budget: { maxChangedLines: 5, exclude: ['**'] } }));
    repo.commit();
    const { code, result } = runJson(repo, '--base', 'main');
    expect(code).toBe(1);
    expect(result.excluded).toEqual([]);
    expect(result.files.map((file) => file.path)).toContain('big.txt');
  });

  test('a committed diff.base of HEAD is never read: no --base is blocked, --base measures the range', () => {
    const repo = repoWithBase({ budget: { maxChangedLines: 5 } });
    repo.write('a.txt', lines('a', 20));
    repo.write(MANIFEST, manifestText({ base: 'HEAD', budget: { maxChangedLines: 5 } }));
    repo.commit();
    const flagless = runJson(repo);
    expect(flagless.code).toBe(2);
    expect(flagless.result.status).toBe('blocked');
    expect(flagless.result.base).toBeNull();
    expect(flagless.result.reasons[0]).toContain('pass --base <ref>');
    expect(flagless.result.reasons[0]).toContain('diff.base is never read');
    expect(runJson(repo, '--base', 'main').code).toBe(1);
  });

  test('a diff.base at the merge base is not read either', () => {
    const repo = repoWithBase({ base: 'main', budget: { maxChangedLines: 5 } });
    repo.write('a.txt', lines('a', 2));
    repo.commit();
    const { code, result } = runJson(repo);
    expect(code).toBe(2);
    expect(result.reasons[0]).toContain('diff.base is never read');
  });

  test('an uncommitted manifest edit changes nothing, and an unreadable one is not read', () => {
    const repo = repoWithBase({ budget: { maxChangedLines: 5 } });
    repo.write('a.txt', lines('a', 20));
    repo.commit();
    repo.write(
      MANIFEST,
      manifestText({ base: 'HEAD', budget: { maxChangedLines: 10000, exclude: ['**'] } }),
    );
    const edited = runJson(repo, '--base', 'main');
    expect(edited.code).toBe(1);
    expect(edited.result.limits.maxChangedLines).toBe(5);
    repo.write(MANIFEST, '{ not json');
    expect(runJson(repo, '--base', 'main').code).toBe(1);
  });

  test('--max-lines and --max-files still override the merge-base limits', () => {
    const repo = repoWithBase({ budget: { maxChangedLines: 5, exclude: ['gen.txt'] } });
    repo.write('a.txt', lines('a', 20));
    repo.write('gen.txt', lines('g', 500));
    repo.commit();
    const { code, result } = runJson(
      repo,
      '--base',
      'main',
      '--max-lines',
      '20',
      '--max-files',
      '1',
    );
    expect(code).toBe(0);
    expect(result.limits).toEqual({ maxChangedLines: 20, maxChangedFiles: 1 });
    expect(result.excluded.map((file) => file.path)).toEqual(['gen.txt']);
  });
});

describe('first adoption: the merge base has no budget', () => {
  test('with no manifest at the merge base, the manifest committed at HEAD is read and reported', () => {
    const repo = repoWithBase();
    repo.write('a.txt', lines('a', 10));
    repo.write(MANIFEST, manifestText({ budget: { maxChangedLines: 3 } }));
    repo.commit();
    const { code, result } = runJson(repo, '--base', 'main');
    expect(code).toBe(1);
    expect(result.budgetSource).toBe('head');
    expect(result.limits.maxChangedLines).toBe(3);
    const text = run(repo, '--base', 'main').out.join('\n');
    expect(text).toContain('budget from the manifest committed at HEAD');
    expect(text).toContain('first adoption');
  });

  test('a merge-base manifest without diff.budget also falls back to HEAD', () => {
    const repo = repoWithBase({ guard: { protected: ['x'] } });
    repo.write('a.txt', lines('a', 2));
    repo.write(MANIFEST, manifestText({ budget: { maxChangedLines: 10 } }));
    repo.commit();
    const { code, result } = runJson(repo, '--base', 'main');
    expect(code).toBe(0);
    expect(result.budgetSource).toBe('head');
  });

  test('a merge-base budget is reported as merge-base in the text output', () => {
    const repo = repoWithBase({ budget: { maxChangedLines: 30 } });
    repo.write('a.txt', lines('a', 2));
    repo.commit();
    const { code, out } = run(repo, '--base', 'main');
    expect(code).toBe(0);
    expect(out.join('\n')).toContain('budget from the manifest committed at the merge base');
  });

  test('no budget at the merge base or at HEAD is blocked, and the fallback is still named', () => {
    const repo = repoWithBase();
    repo.write('a.txt', 'a\n');
    repo.commit();
    const { code, result } = runJson(repo, '--base', 'main');
    expect(code).toBe(2);
    expect(result.reasons[0]).toContain('no diff budget is configured');
    expect(result.budgetSource).toBe('head');
  });
});

describe('an invalid manifest at the source it reads is blocked', () => {
  test('invalid at the merge base is blocked, whatever HEAD has', () => {
    const repo = new TestRepo();
    repos.push(repo);
    repo.write('base.txt', 'base\n');
    repo.write(MANIFEST, '{ not json');
    repo.commit('chore(repo): base');
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write(MANIFEST, manifestText({ budget: { maxChangedLines: 1000 } }));
    repo.commit();
    const { code, result } = runJson(repo, '--base', 'main');
    expect(code).toBe(2);
    expect(result.budgetSource).toBe('merge-base');
    expect(result.reasons[0]).toContain('merge base');
    expect(result.reasons[0]).toContain('not valid JSON');
  });

  test('invalid at HEAD is blocked when HEAD is the source (first adoption)', () => {
    const repo = repoWithBase();
    repo.write(MANIFEST, manifestText({ budget: { maxChangedLines: -1 } }));
    repo.commit();
    const { code, result } = runJson(repo, '--base', 'main', '--max-lines', '10');
    expect(code).toBe(2);
    expect(result.budgetSource).toBe('head');
    expect(result.reasons[0]).toContain('maxChangedLines');
  });

  test('a newer schemaVersion at the merge base is blocked, whatever HEAD has', () => {
    const repo = repoWithBase({ budget: { maxChangedLines: 1000 } });
    repo.git('checkout', '-q', 'main');
    repo.write(MANIFEST, JSON.stringify({ schemaVersion: 99, diff: { budget: {} } }));
    repo.commit();
    const mergeBase = repo.git('rev-parse', 'HEAD');
    repo.git('checkout', '-q', 'feature');
    repo.git('merge', '-q', '--ff-only', 'main');
    repo.write(
      MANIFEST,
      JSON.stringify({ schemaVersion: 1, diff: { budget: { maxChangedLines: 1000 } } }),
    );
    repo.commit();
    const { code, result } = runJson(repo, '--base', 'main');
    expect(code).toBe(2);
    expect(result.budgetSource).toBe('merge-base');
    expect(result.reasons[0]).toContain(`the merge base (${mergeBase.slice(0, 12)})`);
    expect(result.reasons[0]).toContain('schemaVersion 99');
  });

  test('a blocked reason names the repo-relative manifest path, never the working tree', () => {
    const repo = new TestRepo();
    repos.push(repo);
    repo.write(MANIFEST, '{ not json');
    repo.commit('chore(repo): base');
    const { result } = runJson(repo, '--base', 'main', '--max-lines', '10');
    expect(result.reasons[0]).toContain('harness.json is not valid JSON');
    expect(result.reasons[0]).not.toContain(repo.dir);
  });
});

/** `main`: pre (no budget), then `diff` adopted, then more; `feature` forked from pre. */
function staleFork(adopted: string): TestRepo {
  const repo = new TestRepo();
  repos.push(repo);
  repo.write('base.txt', 'base\n');
  repo.commit('chore(repo): pre');
  repo.git('branch', 'feature');
  repo.write(MANIFEST, adopted);
  repo.commit('chore(repo): adopt');
  repo.write('later.txt', 'later\n');
  repo.commit('chore(repo): later');
  repo.git('checkout', '-q', 'feature');
  return repo;
}

describe('a branch forked before the budget landed', () => {
  test('is measured against the base ref budget, not its own (budgetSource base)', () => {
    const repo = staleFork(manifestText({ budget: { maxChangedLines: 10 } }));
    repo.write(MANIFEST, manifestText({ budget: { maxChangedLines: 100000 } }));
    repo.write('big.txt', lines('x', 500));
    repo.commit();
    const { code, result } = runJson(repo, '--base', 'main');
    expect(code).toBe(1);
    expect(result.budgetSource).toBe('base');
    expect(result.limits.maxChangedLines).toBe(10);
    const text = run(repo, '--base', 'main').out.join('\n');
    expect(text).toContain('budget from the manifest committed at the tip of the base ref');
    expect(text).not.toContain('first adoption');
  });

  test('an invalid manifest at the base tip is blocked, never skipped to HEAD', () => {
    const repo = staleFork('{ not json');
    repo.write(MANIFEST, manifestText({ budget: { maxChangedLines: 100000 } }));
    repo.commit();
    const { code, result } = runJson(repo, '--base', 'main');
    expect(code).toBe(2);
    expect(result.budgetSource).toBe('base');
    expect(result.reasons[0]).toContain('the tip of the base ref');
    expect(result.reasons[0]).toContain('not valid JSON');
  });

  test('first adoption still reads HEAD when the moved-on base ref has no budget either', () => {
    const repo = staleFork(manifestText({ guard: { protected: ['x'] } }));
    repo.write(MANIFEST, manifestText({ budget: { maxChangedLines: 3 } }));
    repo.write('a.txt', lines('a', 10));
    repo.commit();
    const { code, result } = runJson(repo, '--base', 'main');
    expect(code).toBe(1);
    expect(result.budgetSource).toBe('head');
    expect(result.limits.maxChangedLines).toBe(3);
  });
});
