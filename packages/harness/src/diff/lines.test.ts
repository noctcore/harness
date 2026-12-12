import { afterAll, describe, expect, test } from 'bun:test';

import { readNumstatOutput, readUnifiedOutput, resolveRange } from './git.js';
import { parseUnifiedDiff } from './lines.js';
import { parseNumstat } from './numstat.js';
import { lines, TestRepo } from './test-repo.js';

const repos: TestRepo[] = [];
afterAll(() => {
  for (const repo of repos) repo.remove();
});

function repoWithBase(files: Record<string, string>): TestRepo {
  const repo = new TestRepo();
  repos.push(repo);
  for (const [path, content] of Object.entries(files)) repo.write(path, content);
  repo.commit('chore(repo): base');
  return repo;
}

function unified(repo: TestRepo) {
  const range = resolveRange('HEAD~1', repo.dir);
  if ('ok' in range) throw new Error(range.reason);
  const out = readUnifiedOutput(range, repo.dir);
  if (!out.ok) throw new Error(out.reason);
  return parseUnifiedDiff(out.stdout);
}

describe('parseUnifiedDiff', () => {
  test('numbers added lines in the new file and removed lines in the old one', () => {
    const repo = repoWithBase({ 'a.txt': 'one\ntwo\nthree\nfour\nfive\n' });
    repo.write('a.txt', 'one\nTWO\nthree\nfour\nfive\nsix\n');
    repo.commit();
    expect(unified(repo)).toEqual([
      {
        path: 'a.txt',
        change: 'modified',
        binary: false,
        modeOnly: false,
        removed: [{ line: 2, text: 'two' }],
        added: [
          { line: 2, text: 'TWO' },
          { line: 6, text: 'six' },
        ],
      },
    ]);
  });

  test('a removed line starting with "--" and an added one starting with "++" are body lines, not file headers', () => {
    const repo = repoWithBase({ 'sql.txt': 'keep\n-- comment\nkeep2\n' });
    repo.write('sql.txt', 'keep\n++ counter\nkeep2\n');
    repo.commit();
    const [file, ...rest] = unified(repo);
    expect(rest).toEqual([]);
    expect(file?.path).toBe('sql.txt');
    // The removed line reads `--- comment` and the added one `+++ counter` in the patch.
    expect(file?.removed).toEqual([{ line: 2, text: '-- comment' }]);
    expect(file?.added).toEqual([{ line: 2, text: '++ counter' }]);
  });

  test('keeps files apart across several files, deletions, additions and binaries', () => {
    const repo = repoWithBase({ 'gone.txt': 'a\nb\n', 'stay.txt': 'x\n', 'bin.dat': 'text\n' });
    repo.git('rm', '-q', 'gone.txt');
    repo.write('new.txt', 'n1\nn2\n');
    repo.write('stay.txt', 'x\ny\n');
    repo.write('bin.dat', new Uint8Array([0, 1, 2, 3, 0]));
    repo.commit();
    const byPath = Object.fromEntries(unified(repo).map((file) => [file.path, file]));
    expect(Object.keys(byPath).sort()).toEqual(['bin.dat', 'gone.txt', 'new.txt', 'stay.txt']);
    expect(byPath['bin.dat']?.binary).toBe(true);
    expect(byPath['gone.txt']?.removed.map((l) => l.text)).toEqual(['a', 'b']);
    expect(byPath['new.txt']?.added).toEqual([
      { line: 1, text: 'n1' },
      { line: 2, text: 'n2' },
    ]);
    expect(byPath['stay.txt']?.added).toEqual([{ line: 2, text: 'y' }]);
  });

  test('a path with a space and a non-ASCII path keep their names', () => {
    const repo = repoWithBase({ 'a b.txt': 'one\n', 'wéb.txt': 'one\n' });
    repo.write('a b.txt', 'two\n');
    repo.write('wéb.txt', 'two\n');
    repo.commit();
    expect(unified(repo).map((file) => file.path)).toEqual(['a b.txt', 'wéb.txt']);
  });

  test('a "\\ No newline" marker is not a line', () => {
    const repo = repoWithBase({ 'a.txt': 'one\ntwo' });
    repo.write('a.txt', 'one\ntwo\nthree');
    repo.commit();
    const [file] = unified(repo);
    expect(file?.removed.map((l) => l.text)).toEqual(['two']);
    expect(file?.added.map((l) => l.text)).toEqual(['two', 'three']);
  });

  test('throws on a hunk it cannot read instead of undercounting', () => {
    expect(() => parseUnifiedDiff('diff --git a/x b/x\n@@ -1 +1 @@\n ctx\n')).toThrow(
      'unreadable diff line inside a hunk',
    );
  });

  test('throws on a hunk that comes before any file header instead of dropping its lines', () => {
    expect(() => parseUnifiedDiff('@@ -0,0 +1 @@\n+it.only("x")\n')).toThrow(
      'a hunk before any "diff --git" file header',
    );
  });
});

describe('parseNumstat and the git readers', () => {
  test('reads counts, marks binary rows, and keeps an odd path whole', () => {
    expect(parseNumstat('3\t1\ta.ts\0-\t-\timg.png\0' + '0\t2\tdir/we ird\tname.txt\0')).toEqual([
      { path: 'a.ts', added: 3, removed: 1, binary: false },
      { path: 'img.png', added: 0, removed: 0, binary: true },
      { path: 'dir/we ird\tname.txt', added: 0, removed: 2, binary: false },
    ]);
    expect(() => parseNumstat('garbage\0')).toThrow('unreadable numstat record');
    expect(() => parseNumstat('x\ty\tpath\0')).toThrow('unreadable numstat counts');
  });

  test('numstat output from a real repo has one row per file with --no-renames', () => {
    const repo = repoWithBase({ 'old.txt': lines('l', 8) });
    repo.git('mv', 'old.txt', 'new.txt');
    repo.commit();
    const range = resolveRange('HEAD~1', repo.dir);
    if ('ok' in range) throw new Error(range.reason);
    const out = readNumstatOutput(range, repo.dir);
    if (!out.ok) throw new Error(out.reason);
    expect(parseNumstat(out.stdout).map((row) => [row.path, row.added, row.removed])).toEqual([
      ['new.txt', 8, 0],
      ['old.txt', 0, 8],
    ]);
  });
});
