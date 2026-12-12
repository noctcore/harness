import { afterAll, describe, expect, test } from 'bun:test';

import { type DiffBudgetResult, runDiffCli } from './cli.js';
import {
  type GitRunner,
  nodeGit,
  readNumstatOutput,
  readUnifiedOutput,
  resolveRange,
} from './git.js';
import { parseUnifiedDiff } from './lines.js';
import { parseNumstat } from './numstat.js';
import { lines, TestRepo } from './test-repo.js';

const repos: TestRepo[] = [];
afterAll(() => {
  for (const repo of repos) repo.remove();
});

function featureRepo(files: Record<string, string> = { 'base.txt': 'base\n' }): TestRepo {
  const repo = new TestRepo();
  repos.push(repo);
  for (const [path, content] of Object.entries(files)) repo.write(path, content);
  repo.commit('chore(repo): base');
  repo.git('checkout', '-q', '-b', 'feature');
  return repo;
}

function budget(
  repo: TestRepo,
  argv: string[],
  git?: GitRunner,
): { code: number; result: DiffBudgetResult } {
  const out: string[] = [];
  const code = runDiffCli(['budget', '--json', '--dir', repo.dir, ...argv], {
    cwd: repo.dir,
    stdout: (line) => out.push(line),
    stderr: () => undefined,
    ...(git === undefined ? {} : { git }),
  });
  return { code, result: JSON.parse(out.join('\n')) as DiffBudgetResult };
}

function unified(repo: TestRepo, base = 'main', dir = repo.dir) {
  const range = resolveRange(base, dir);
  if ('ok' in range) throw new Error(range.reason);
  const out = readUnifiedOutput(range, dir);
  if (!out.ok) throw new Error(out.reason);
  return parseUnifiedDiff(out.stdout);
}

describe('a branch cannot hide lines with its own attributes or the ambient config', () => {
  test('`* -diff` in the branch .gitattributes still counts every line', () => {
    const repo = featureRepo();
    repo.write('.gitattributes', '* -diff\n');
    repo.write('big.txt', lines('x', 500));
    repo.commit();
    const { code, result } = budget(repo, ['--base', 'main', '--max-lines', '1000']);
    expect(code).toBe(0);
    expect(result.totals).toEqual({ lines: 501, files: 2 });
    const big = unified(repo).find((file) => file.path === 'big.txt');
    expect(big?.binary).toBe(false);
    expect(big?.added).toHaveLength(500);
    expect(budget(repo, ['--base', 'main', '--max-lines', '100']).code).toBe(1);
  });

  test('a diff=<driver> attribute with a textconv or external driver changes nothing', () => {
    const repo = featureRepo();
    repo.git('config', 'diff.up.textconv', 'printf converted >&2; echo');
    repo.git('config', 'diff.external', 'true');
    repo.write('.gitattributes', '*.txt diff=up\n');
    repo.write('big.txt', lines('x', 120));
    repo.commit();
    const { result } = budget(repo, ['--base', 'main', '--max-lines', '1000']);
    expect(result.totals).toEqual({ lines: 121, files: 2 });
    expect(unified(repo).find((file) => file.path === 'big.txt')?.added).toHaveLength(120);
  });

  test('diff.noprefix does not make the reader strip a real b/ folder', () => {
    const repo = featureRepo();
    repo.git('config', 'diff.noprefix', 'true');
    repo.write('b/real.txt', 'one\n');
    repo.commit();
    expect(unified(repo).map((file) => file.path)).toEqual(['b/real.txt']);
    expect(budget(repo, ['--base', 'main', '--max-lines', '5']).result.files[0]?.path).toBe(
      'b/real.txt',
    );
  });

  test('diff.relative measures the whole repo even when --dir is a subfolder', () => {
    const repo = featureRepo({ 'sub/keep.txt': 'k\n' });
    repo.git('config', 'diff.relative', 'true');
    repo.write('sub/a.txt', 'a\n');
    repo.write('other.txt', 'o\n');
    repo.commit();
    const sub = `${repo.dir}/sub`;
    const { result } = budget(repo, ['--dir', sub, '--base', 'main', '--max-lines', '5']);
    expect(result.totals).toEqual({ lines: 2, files: 2 });
    expect(
      unified(repo, 'main', sub)
        .map((file) => file.path)
        .sort(),
    ).toEqual(['other.txt', 'sub/a.txt']);
  });
});

describe('a git older than 2.40 is blocked, never a silent pass', () => {
  const fakeVersion =
    (version: string): GitRunner =>
    (args, cwd) =>
      args[0] === '--version' ? { ok: true, stdout: version } : nodeGit(args, cwd);

  test('2.39 is blocked with the reason; 2.40 and an Apple build are fine', () => {
    const repo = featureRepo();
    repo.write('a.txt', 'a\n');
    repo.commit();
    const old = budget(
      repo,
      ['--base', 'main', '--max-lines', '9'],
      fakeVersion('git version 2.39.5'),
    );
    expect(old.code).toBe(2);
    expect(old.result.reasons[0]).toContain('git 2.40 or newer');
    expect(
      budget(repo, ['--base', 'main', '--max-lines', '9'], fakeVersion('git version 2.40.0')).code,
    ).toBe(0);
    expect(
      budget(
        repo,
        ['--base', 'main', '--max-lines', '9'],
        fakeVersion('git version 2.50.1 (Apple Git-155)'),
      ).code,
    ).toBe(0);
  });

  test('a version it cannot read is blocked too', () => {
    const repo = featureRepo();
    expect(
      budget(repo, ['--base', 'main', '--max-lines', '9'], fakeVersion('something else')).code,
    ).toBe(2);
  });
});

describe('the line reader lists every file of the diff', () => {
  test('a mode-only change, a binary file, a deleted empty file and an added empty file', () => {
    const repo = featureRepo({
      'hook.sh': '#!/bin/sh\necho hi\n',
      'empty.txt': '',
      'logo.dat': 'text\n',
    });
    repo.git('rm', '-q', 'empty.txt');
    repo.write('fresh.txt', '');
    repo.write('logo.dat', new Uint8Array([0, 1, 2, 0, 9]));
    repo.git('add', '-A');
    repo.git('update-index', '--chmod=+x', 'hook.sh'); // the index mode, so it works on any OS
    repo.git('commit', '-q', '-m', 'chore(repo): change');
    const byPath = Object.fromEntries(unified(repo).map((file) => [file.path, file]));
    expect(Object.keys(byPath).sort()).toEqual(['empty.txt', 'fresh.txt', 'hook.sh', 'logo.dat']);
    expect(byPath['hook.sh']).toMatchObject({ modeOnly: true, binary: false, change: 'modified' });
    expect(byPath['logo.dat']).toMatchObject({ binary: true, modeOnly: false, change: 'modified' });
    expect(byPath['empty.txt']).toMatchObject({
      change: 'deleted',
      binary: false,
      modeOnly: false,
    });
    expect(byPath['fresh.txt']).toMatchObject({ change: 'added', binary: false, modeOnly: false });
    expect(byPath['hook.sh']?.added).toEqual([]);
  });

  test('a mode change with content changes is not mode-only', () => {
    const repo = featureRepo({ 'run.sh': 'one\n' });
    repo.write('run.sh', 'two\n');
    repo.git('add', '-A');
    repo.git('update-index', '--chmod=+x', 'run.sh');
    repo.git('commit', '-q', '-m', 'chore(repo): change');
    expect(unified(repo)[0]).toMatchObject({ path: 'run.sh', modeOnly: false });
    expect(unified(repo)[0]?.added).toHaveLength(1);
  });

  test('paths git quotes: a double quote, a tab and a newline survive', () => {
    const repo = featureRepo();
    const names = ['we"ird.txt', 'tab\there.txt', 'new\nline.txt', 'sp ace.txt'];
    // Straight into the index: Windows cannot create these as files.
    repo.commitBlobs(Object.fromEntries(names.map((name) => [name, 'one\n'])));
    expect(
      unified(repo)
        .map((file) => file.path)
        .sort(),
    ).toEqual([...names].sort());
    const range = resolveRange('main', repo.dir);
    if ('ok' in range) throw new Error(range.reason);
    const numstat = readNumstatOutput(range, repo.dir);
    if (!numstat.ok) throw new Error(numstat.reason);
    expect(
      parseNumstat(numstat.stdout)
        .map((row) => row.path)
        .sort(),
    ).toEqual([...names].sort());
  });
});

describe('parseUnifiedDiff on quoted headers', () => {
  test('octal escapes decode as UTF-8, with backslash and quote escapes', () => {
    const patch = [
      'diff --git "a/w\\303\\251b.txt" "b/w\\303\\251b.txt"',
      '--- "a/w\\303\\251b.txt"',
      '+++ "b/w\\303\\251b.txt"',
      '@@ -0,0 +1 @@',
      '+x',
      'diff --git "a/q\\"s\\\\b.txt" "b/q\\"s\\\\b.txt"',
      'new mode 100755',
      '',
    ].join('\n');
    const files = parseUnifiedDiff(patch);
    expect(files.map((file) => file.path)).toEqual(['wéb.txt', 'q"s\\b.txt']);
    expect(files[0]?.added).toEqual([{ line: 1, text: 'x' }]);
  });

  test('throws on an escape it does not know and on a header it cannot read', () => {
    expect(() => parseUnifiedDiff('diff --git "a/x\\qy" "b/x\\qy"\n')).toThrow('escape');
    expect(() => parseUnifiedDiff('diff --git nonsense\n')).toThrow('unreadable');
  });
});

describe('limits and the manifest gate', () => {
  test('--max-files wins over the manifest maxChangedFiles', () => {
    const repo = featureRepo();
    for (const name of ['a', 'b', 'c']) repo.write(`${name}.txt`, 'x\n');
    repo.commit();
    repo.write(
      '.noctcore/harness.json',
      JSON.stringify({ diff: { budget: { maxChangedFiles: 1 } } }),
    );
    expect(budget(repo, ['--base', 'main']).code).toBe(1);
    const flagged = budget(repo, ['--base', 'main', '--max-files', '5']);
    expect(flagged.code).toBe(0);
    expect(flagged.result.limits).toEqual({ maxChangedLines: null, maxChangedFiles: 5 });
  });

  test('a manifest with a newer schemaVersion is blocked', () => {
    const repo = featureRepo();
    repo.write(
      '.noctcore/harness.json',
      JSON.stringify({ schemaVersion: 99, diff: { budget: { maxChangedLines: 1000 } } }),
    );
    const { code, result } = budget(repo, ['--base', 'main']);
    expect(code).toBe(2);
    expect(result.reasons[0]).toContain('schemaVersion');
    repo.write(
      '.noctcore/harness.json',
      JSON.stringify({ schemaVersion: 1, diff: { budget: { maxChangedLines: 1000 } } }),
    );
    expect(budget(repo, ['--base', 'main']).code).toBe(0);
  });
});
