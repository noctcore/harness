import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, test } from 'bun:test';

import { runCli } from './cli.js';
import { hashEntries, nodeFingerprintDeps, treeFingerprint } from './verdict/fingerprint.js';
import { cleanupRepos, git, makeRepo, writeIn } from './verdict/helpers.test-util.js';
import { parseVerdict } from './verdict/parse.js';
import { branchSegment, isValidReviewer, recordPath, sameReviewer } from './verdict/record.js';
import { runVerdictCli, type VerdictIO } from './verdict-cli.js';

afterAll(cleanupRepos);

/** Whether this machine can make a FIFO (`mkfifo` on the path and a file system that holds one). */
function canMakeFifo(): boolean {
  const dir = mkdtempSync(path.join(tmpdir(), 'harness-fifo-probe-'));
  try {
    return spawnSync('mkfifo', [path.join(dir, 'probe')]).status === 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface Run {
  code: number;
  out: string[];
  err: string[];
}

function run(repo: string, argv: string[], extra: Partial<VerdictIO> = {}): Run {
  const out: string[] = [];
  const err: string[] = [];
  const code = runVerdictCli(argv, {
    cwd: repo,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    ...extra,
  });
  return { code, out, err };
}

function record(
  repo: string,
  reviewer: string,
  output: string | Buffer,
  extra: string[] = [],
): Run {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'harness-verdict-in-')), 'out.txt');
  writeFileSync(file, output, 'utf8');
  return run(repo, [
    'record',
    '--reviewer',
    reviewer,
    '--from',
    file,
    '--dir',
    '.verdicts',
    ...extra,
  ]);
}

function check(repo: string, require: string, extra: string[] = []): Run {
  return run(repo, ['check', '--require', require, '--dir', '.verdicts', ...extra]);
}

describe('parseVerdict', () => {
  test('the last matching line wins', () => {
    expect(parseVerdict('VERDICT: HOLD\nmore thought\nVERDICT: MERGE\n')).toBe('MERGE');
    expect(parseVerdict('VERDICT: MERGE\nactually\nVERDICT: HOLD')).toBe('HOLD');
  });

  test('no token is null, never a default', () => {
    expect(parseVerdict('looks fine to me\n')).toBeNull();
    expect(parseVerdict('')).toBeNull();
  });

  test('is strict: case, decoration and leading text do not match', () => {
    expect(parseVerdict('VERDICT: merge')).toBeNull();
    expect(parseVerdict('**VERDICT: MERGE**')).toBeNull();
    expect(parseVerdict(' VERDICT: MERGE')).toBeNull();
    expect(parseVerdict('the VERDICT: MERGE')).toBeNull();
    expect(parseVerdict('VERDICT:MERGE')).toBeNull();
    expect(parseVerdict('VERDICT: MERGE now')).toBeNull();
  });

  test('a token line inside a code fence still counts (documented, strict last line)', () => {
    expect(parseVerdict('```\nVERDICT: MERGE\n```\n')).toBe('MERGE');
  });

  test('trailing spaces and CRLF are tolerated', () => {
    expect(parseVerdict('VERDICT: CHANGES_REQUESTED   \r\n')).toBe('CHANGES_REQUESTED');
  });

  test('a later non-matching line does not erase an earlier verdict', () => {
    expect(parseVerdict('VERDICT: MERGE\nverdict: hold\n')).toBe('MERGE');
  });
});

/** The paths the fingerprint reads a regular file for. */
function hashEntriesOf(repo: string): string[] {
  const seen: string[] = [];
  treeFingerprint(repo, {
    ...nodeFingerprintDeps,
    readFile(file) {
      const bytes = nodeFingerprintDeps.readFile(file);
      if (bytes !== null) seen.push(path.relative(repo, file));
      return bytes;
    },
  });
  return seen;
}

describe('treeFingerprint', () => {
  test('is stable across runs and moves with an untracked file', () => {
    const repo = makeRepo();
    const first = treeFingerprint(repo);
    expect(treeFingerprint(repo)).toEqual(first);
    expect(first.commit).toBe(git(repo, 'rev-parse', 'HEAD'));
    writeIn(repo, 'new.txt', 'x');
    const second = treeFingerprint(repo);
    expect(second.commit).toBe(first.commit);
    expect(second.fingerprint).not.toBe(first.fingerprint);
  });

  test('ignores gitignored files and moves with an edit to a tracked file', () => {
    const repo = makeRepo();
    const first = treeFingerprint(repo).fingerprint;
    writeIn(repo, 'noise.log', 'ignored');
    writeIn(repo, '.verdicts/x.json', '{}');
    expect(treeFingerprint(repo).fingerprint).toBe(first);
    writeIn(repo, 'a.txt', 'changed\n');
    expect(treeFingerprint(repo).fingerprint).not.toBe(first);
  });

  test('pins the digest of a fixed tree to the value the existing algorithm gives', () => {
    // A repo with no commit: files are listed untracked, the commit is `unknown`.
    const repo = makeRepo(false);
    writeIn(repo, 'd/b.txt', 'beta\n');
    writeIn(repo, 'skip.log', 'ignored\n');
    writeIn(repo, 'c.txt', 'gamma\n');
    expect(treeFingerprint(repo)).toEqual({
      commit: 'unknown',
      fingerprint: 'b24c6a636f5a138258b9b9833909ea084d1edaa61032b18f94d00664b5b82d3d',
    });
  });

  test('follows a link to a file, skips a dangling link and a directory', () => {
    const repo = makeRepo();
    writeIn(repo, 'real.txt', 'content\n');
    symlinkSync('real.txt', path.join(repo, 'link.txt'));
    mkdirSync(path.join(repo, 'dir'));
    const withLink = treeFingerprint(repo).fingerprint;
    // The link is hashed by its target's bytes, under its own path.
    expect(hashEntriesOf(repo)).toContain('link.txt');
    symlinkSync('nowhere.txt', path.join(repo, 'dangling.txt'));
    expect(hashEntriesOf(repo)).not.toContain('dangling.txt');
    expect(treeFingerprint(repo).fingerprint).toBe(withLink);
    writeIn(repo, 'real.txt', 'changed\n');
    expect(treeFingerprint(repo).fingerprint).not.toBe(withLink);
  });

  test.skipIf(!canMakeFifo())(
    'skips a tracked path replaced by a FIFO instead of blocking on it (needs mkfifo)',
    () => {
      const repo = makeRepo();
      const before = treeFingerprint(repo).fingerprint;
      rmSync(path.join(repo, 'a.txt'));
      expect(spawnSync('mkfifo', [path.join(repo, 'a.txt')]).status).toBe(0);
      const script = `import { treeFingerprint } from ${JSON.stringify(
        path.resolve(import.meta.dir, 'verdict/fingerprint.ts'),
      )}; console.log(treeFingerprint(${JSON.stringify(repo)}).fingerprint);`;
      // A child with a timeout, so a regression fails here instead of hanging the suite.
      const child = spawnSync(process.execPath, ['-e', script], {
        encoding: 'utf8',
        timeout: 10_000,
        killSignal: 'SIGKILL',
      });
      expect(child.error).toBeUndefined();
      expect(child.status).toBe(0);
      const fingerprint = child.stdout.trim();
      expect(fingerprint).toHaveLength(64);
      // The FIFO is skipped like any non-regular file, so the path drops out of the digest.
      expect(fingerprint).not.toBe(before);
    },
    20_000,
  );

  test('hashEntries ignores input order and skips nothing', () => {
    const a = { path: 'a', sha: '1' };
    const b = { path: 'b', sha: '2' };
    expect(hashEntries([a, b])).toBe(hashEntries([b, a]));
    expect(hashEntries([a, b])).not.toBe(hashEntries([a]));
  });
});

describe('record paths', () => {
  const dir = path.join(tmpdir(), 'verdict-store');

  test('a branch with slashes becomes one segment', () => {
    const seg = branchSegment('feat/verdict-record');
    expect(seg).not.toContain('/');
    expect(branchSegment('feat/x')).not.toBe(branchSegment('feat-x'));
    expect(branchSegment('main')).toMatch(/^main-[0-9a-f]{12}$/u);
  });

  test('two distinct branch names never share a record file', () => {
    const names = [
      'feat/x',
      'feat-x',
      branchSegment('feat/x'),
      branchSegment(branchSegment('feat/x')),
      'Main',
      'main',
      'MAIN',
      'a/b',
      'A/B',
      'a-b',
      '',
      '/',
      '.',
    ];
    const files = names.map((name) => {
      const target = recordPath(dir, name, 'rev');
      if ('error' in target) throw new Error(target.error);
      return target.path;
    });
    // Compared as a case-insensitive file system would see them.
    expect(new Set(files.map((file) => file.toLowerCase())).size).toBe(names.length);
  });

  test('traversal and absolute branch names stay inside the directory', () => {
    for (const branch of ['../../etc', '/etc/passwd', '..', '.', '', 'a/../../b', 'C:\\x\\y']) {
      const target = recordPath(dir, branch, 'rev');
      if ('error' in target) throw new Error(target.error);
      const rel = path.relative(dir, target.path);
      expect(rel.startsWith('..')).toBe(false);
      expect(path.isAbsolute(rel)).toBe(false);
      expect(rel.split(path.sep)).toHaveLength(2);
    }
  });

  test('the containment check itself refuses a segment that escapes', () => {
    for (const segment of ['..', '../x', '/abs', 'a/../..']) {
      const target = recordPath(dir, 'main', 'rev', () => segment);
      expect('error' in target).toBe(true);
    }
    expect('path' in recordPath(dir, 'main', 'rev', () => 'ok')).toBe(true);
  });

  test('reviewer names that differ only by case share one file, other reviewers do not', () => {
    const file = (reviewer: string): string => {
      const target = recordPath(dir, 'main', reviewer);
      if ('error' in target) throw new Error(target.error);
      return target.path;
    };
    expect(file('Gate')).toBe(file('gate'));
    expect(file('GATE')).toBe(file('gate'));
    expect(path.basename(file('Gate'))).toBe('gate.json');
    expect(file('gate')).not.toBe(file('gate2'));
    expect(file('kirei-gate')).not.toBe(file('gate'));
  });

  test('only ASCII case folds: the Kelvin sign is not a K', () => {
    expect(sameReviewer('\u212Airei', 'kirei')).toBe(false);
    expect(sameReviewer('KIREI', 'kirei')).toBe(true);
  });

  test('a reviewer that is a path, absolute or dotted is refused', () => {
    for (const name of ['../x', '..', '.', '/abs', 'a/b', 'a\\b', '', '.hidden', 'x..y', 'a b']) {
      expect(isValidReviewer(name)).toBe(false);
      expect('error' in recordPath(dir, 'main', name)).toBe(true);
    }
    expect(isValidReviewer('kirei-gate_2.0')).toBe(true);
  });
});

describe('verdict record', () => {
  test('writes the record pinned to the tree, atomically, with no temp file left', () => {
    const repo = makeRepo();
    const result = record(repo, 'gate', 'VERDICT: MERGE\n', ['--model', 'm1', '--base', 'main']);
    expect(result.code).toBe(0);
    const dir = path.join(repo, '.verdicts', branchSegment('main'));
    expect(readdirSync(dir)).toEqual(['gate.json']);
    const rec = JSON.parse(readFileSync(path.join(dir, 'gate.json'), 'utf8'));
    expect(rec).toMatchObject({
      schemaVersion: 1,
      reviewer: 'gate',
      model: 'm1',
      verdict: 'MERGE',
      base: 'main',
      commit: git(repo, 'rev-parse', 'HEAD'),
    });
    expect(rec.fingerprint).toBe(treeFingerprint(repo).fingerprint);
    expect(Number.isNaN(Date.parse(rec.recordedAt))).toBe(false);
  });

  test('outputSha256 is the digest of the exact input bytes', () => {
    const repo = makeRepo();
    const bytes = Buffer.concat([
      Buffer.from('notes \xff here\r\nVERDICT: MERGE   \r\n\r\n  \n', 'latin1'),
    ]);
    expect(bytes.includes(0xff)).toBe(true);
    expect(record(repo, 'gate', bytes).code).toBe(0);
    const rec = JSON.parse(
      readFileSync(path.join(repo, '.verdicts', branchSegment('main'), 'gate.json'), 'utf8'),
    );
    expect(rec.outputSha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(rec.verdict).toBe('MERGE');
  });

  test('a missing token is an error and writes nothing', () => {
    const repo = makeRepo();
    const result = record(repo, 'gate', 'looks fine\nverdict: merge\n');
    expect(result.code).toBe(1);
    expect(result.err.join('\n')).toContain('VERDICT');
    expect(() => readdirSync(path.join(repo, '.verdicts'))).toThrow();
  });

  test('reads stdin when --from is -', () => {
    const repo = makeRepo();
    const result = run(
      repo,
      ['record', '--reviewer', 'gate', '--from', '-', '--dir', '.verdicts'],
      {
        readInput: () => Buffer.from('VERDICT: PASS\n'),
      },
    );
    expect(result.code).toBe(0);
  });

  test('a reviewer that escapes the directory exits 2 and writes nothing', () => {
    const repo = makeRepo();
    for (const name of ['../x', '/abs/x', 'a/b']) {
      const result = record(repo, name, 'VERDICT: MERGE\n');
      expect(result.code).toBe(2);
    }
    expect(() => readdirSync(path.join(repo, '.verdicts'))).toThrow();
    expect(() => readFileSync(path.join(repo, '.verdicts', 'x.json'))).toThrow();
  });

  test('a branch named like a traversal writes inside the directory', () => {
    const repo = makeRepo();
    const result = run(
      repo,
      ['record', '--reviewer', 'gate', '--from', 'x', '--dir', '.verdicts'],
      {
        readInput: () => Buffer.from('VERDICT: MERGE'),
        branch: () => '../../outside',
      },
    );
    expect(result.code).toBe(0);
    const entries = readdirSync(path.join(repo, '.verdicts'));
    expect(entries).toHaveLength(1);
    expect(entries[0]).not.toContain('/');
  });

  test('no directory anywhere is a usage error', () => {
    const repo = makeRepo();
    const result = run(repo, ['record', '--reviewer', 'gate', '--from', 'x'], {
      readInput: () => Buffer.from('VERDICT: MERGE'),
    });
    expect(result.code).toBe(2);
    expect(result.err.join('\n')).toContain('verdict.dir');
  });
});

describe('verdict check', () => {
  test('reviewer names are case-insensitive: GATE finds a record written as gate', () => {
    const repo = makeRepo();
    record(repo, 'gate', 'VERDICT: MERGE\n');
    const result = check(repo, 'GATE');
    expect(result.code).toBe(0);
    expect(result.out[0]).toContain('passed');
  });

  test('recording Gate after gate replaces the one record, whatever the file system', () => {
    const repo = makeRepo();
    record(repo, 'gate', 'VERDICT: HOLD\n');
    record(repo, 'Gate', 'VERDICT: MERGE\n');
    expect(check(repo, 'gate').code).toBe(0);
    const files = readdirSync(
      path.join(repo, '.verdicts', readdirSync(path.join(repo, '.verdicts'))[0]!),
    );
    expect(files).toEqual(['gate.json']);
  });

  test('two different reviewers still keep two records', () => {
    const repo = makeRepo();
    record(repo, 'gate', 'VERDICT: MERGE\n');
    record(repo, 'other', 'VERDICT: HOLD\n');
    expect(check(repo, 'gate').code).toBe(0);
    expect(check(repo, 'other').code).toBe(1);
  });

  test('accept: a matching accepting record passes', () => {
    const repo = makeRepo();
    record(repo, 'gate', 'VERDICT: MERGE\n');
    const result = check(repo, 'gate');
    expect(result.code).toBe(0);
    expect(result.out[0]).toContain('passed');
  });

  test('reject: a non-accepting token fails', () => {
    const repo = makeRepo();
    record(repo, 'gate', 'VERDICT: HOLD\n');
    const result = check(repo, 'gate');
    expect(result.code).toBe(1);
    expect(result.out[0]).toContain('HOLD');
  });

  test('stale commit: a new commit after the record fails', () => {
    const repo = makeRepo();
    record(repo, 'gate', 'VERDICT: MERGE\n');
    writeIn(repo, 'b.txt', 'more\n');
    git(repo, 'add', 'b.txt');
    git(repo, 'commit', '-q', '-m', 'chore(repo): second');
    const result = check(repo, 'gate');
    expect(result.code).toBe(1);
    expect(result.out[0]).toContain('stale');
  });

  test('stale commit alone: an empty commit leaves the files and still fails', () => {
    const repo = makeRepo();
    record(repo, 'gate', 'VERDICT: MERGE\n');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'chore(repo): empty');
    const result = check(repo, 'gate');
    expect(result.code).toBe(1);
    expect(result.out[0]).toContain('judged commit');
  });

  test('same commit but a dirty tree fails', () => {
    const repo = makeRepo();
    record(repo, 'gate', 'VERDICT: MERGE\n');
    writeIn(repo, 'a.txt', 'edited after review\n');
    const result = check(repo, 'gate');
    expect(result.code).toBe(1);
    expect(result.out[0]).toContain('files changed');
  });

  test('an untracked file added after the record also fails', () => {
    const repo = makeRepo();
    record(repo, 'gate', 'VERDICT: MERGE\n');
    writeIn(repo, 'sneaky.txt', 'x');
    expect(check(repo, 'gate').code).toBe(1);
  });

  test('missing record is blocked (exit 2)', () => {
    const repo = makeRepo();
    const result = check(repo, 'gate');
    expect(result.code).toBe(2);
    expect(result.out[0]).toContain('blocked');
  });

  test('two required reviewers with one missing: blocked wins', () => {
    const repo = makeRepo();
    record(repo, 'one', 'VERDICT: MERGE\n');
    const result = check(repo, 'one,two');
    expect(result.code).toBe(2);
    expect(result.out.map((l) => l.split(' ')[0])).toEqual(['passed', 'blocked']);
  });

  test('blocked outranks failed', () => {
    const repo = makeRepo();
    record(repo, 'one', 'VERDICT: HOLD\n');
    expect(check(repo, 'one,two').code).toBe(2);
  });

  test('a record from another branch does not count', () => {
    const repo = makeRepo();
    git(repo, 'checkout', '-q', '-b', 'other');
    record(repo, 'gate', 'VERDICT: MERGE\n');
    git(repo, 'checkout', '-q', 'main');
    expect(check(repo, 'gate').code).toBe(2);
  });

  test('a corrupt record fails rather than passing', () => {
    const repo = makeRepo();
    mkdirSync(path.join(repo, '.verdicts', branchSegment('main')), { recursive: true });
    writeFileSync(
      path.join(repo, '.verdicts', branchSegment('main'), 'gate.json'),
      '{not json',
      'utf8',
    );
    expect(check(repo, 'gate').code).toBe(1);
  });

  test('a record whose fields are edited to accept still needs the tree to match', () => {
    const repo = makeRepo();
    record(repo, 'gate', 'VERDICT: HOLD\n');
    const file = path.join(repo, '.verdicts', branchSegment('main'), 'gate.json');
    const rec = JSON.parse(readFileSync(file, 'utf8'));
    rec.verdict = 'MERGE';
    rec.fingerprint = 'f'.repeat(64);
    writeFileSync(file, JSON.stringify(rec), 'utf8');
    expect(check(repo, 'gate').code).toBe(1);
  });

  describe('unusable records fail', () => {
    const valid = {
      schemaVersion: 1,
      reviewer: 'gate',
      verdict: 'MERGE',
      commit: 'c',
      fingerprint: 'f',
      recordedAt: '2026-12-12T00:00:00.000Z',
      outputSha256: 'a',
    };
    const cases: [string, unknown][] = [
      ['wrong schemaVersion', { ...valid, schemaVersion: 2 }],
      ['no reviewer', { ...valid, reviewer: undefined }],
      ['no recordedAt', { ...valid, recordedAt: undefined }],
      ['no outputSha256', { ...valid, outputSha256: undefined }],
      ['an array', []],
      ['null', null],
    ];
    for (const [name, value] of cases) {
      test(name, () => {
        const repo = makeRepo();
        // Make the record otherwise match the tree so only its shape is wrong.
        const tree = treeFingerprint(repo);
        const body =
          typeof value === 'object' && value !== null && !Array.isArray(value)
            ? { ...value, commit: tree.commit, fingerprint: tree.fingerprint }
            : value;
        mkdirSync(path.join(repo, '.verdicts', branchSegment('main')), { recursive: true });
        writeFileSync(
          path.join(repo, '.verdicts', branchSegment('main'), 'gate.json'),
          JSON.stringify(body),
          'utf8',
        );
        const result = check(repo, 'gate');
        expect(result.code).toBe(1);
        expect(result.out[0]).toContain('unusable');
      });
    }
  });

  test('a record copied from another reviewer fails', () => {
    const repo = makeRepo();
    record(repo, 'one', 'VERDICT: MERGE\n');
    const dir = path.join(repo, '.verdicts', branchSegment('main'));
    copyFileSync(path.join(dir, 'one.json'), path.join(dir, 'two.json'));
    expect(check(repo, 'one').code).toBe(0);
    const result = check(repo, 'two');
    expect(result.code).toBe(1);
    expect(result.out[0]).toContain('belongs to reviewer');
  });

  test('--json prints one document with every reviewer', () => {
    const repo = makeRepo();
    record(repo, 'one', 'VERDICT: PASS\n');
    const result = check(repo, 'one,two', ['--json']);
    const doc = JSON.parse(result.out.join('\n'));
    expect(doc.status).toBe('blocked');
    expect(doc.reviewers.map((r: { status: string }) => r.status)).toEqual(['passed', 'blocked']);
    expect(doc.commit).toBe(git(repo, 'rev-parse', 'HEAD'));
  });

  test('no directory configured is blocked with a reason', () => {
    const repo = makeRepo();
    const result = run(repo, ['check', '--require', 'gate']);
    expect(result.code).toBe(2);
    expect(result.out[0]).toContain('no verdict directory');
  });

  test('a required reviewer that is a path is blocked, never read', () => {
    const repo = makeRepo();
    const result = check(repo, '../x');
    expect(result.code).toBe(2);
  });

  test('--require is needed', () => {
    const repo = makeRepo();
    expect(run(repo, ['check', '--dir', '.verdicts']).code).toBe(2);
  });
});

describe('manifest verdict section', () => {
  function manifest(repo: string, verdict: unknown): void {
    writeIn(repo, '.noctcore/harness.json', JSON.stringify({ verdict }));
    git(repo, 'add', '.noctcore/harness.json');
    git(repo, 'commit', '-q', '-m', 'chore(repo): manifest');
  }

  test('dir and accept come from the manifest', () => {
    const repo = makeRepo();
    manifest(repo, { dir: '.verdicts', accept: ['SHIP'] });
    const rec = run(repo, ['record', '--reviewer', 'gate', '--from', 'x'], {
      readInput: () => Buffer.from('VERDICT: SHIP'),
    });
    expect(rec.code).toBe(0);
    expect(run(repo, ['check', '--require', 'gate']).code).toBe(0);
    // MERGE is no longer an accepting token once accept is overridden.
    run(repo, ['record', '--reviewer', 'gate', '--from', 'x'], {
      readInput: () => Buffer.from('VERDICT: MERGE'),
    });
    expect(run(repo, ['check', '--require', 'gate']).code).toBe(1);
  });

  test('a manifest dir outside the repository is blocked, absolute or with ..', () => {
    for (const dir of ['../escape', '/tmp/escape', 'a/../../escape']) {
      const repo = makeRepo();
      manifest(repo, { dir });
      const checked = run(repo, ['check', '--require', 'gate']);
      expect(checked.code).toBe(2);
      expect(checked.out[0]).toContain('outside the repository');
      const rec = run(repo, ['record', '--reviewer', 'gate', '--from', 'x'], {
        readInput: () => Buffer.from('VERDICT: MERGE'),
      });
      expect(rec.code).toBe(2);
    }
  });

  test('a manifest dir that is the repository root says so, not that it is outside', () => {
    for (const dir of ['.', './', 'a/..']) {
      const repo = makeRepo();
      manifest(repo, { dir });
      const checked = run(repo, ['check', '--require', 'gate']);
      expect(checked.code).toBe(2);
      expect(checked.out[0]).toBe(
        `blocked gate: verdict.dir ${JSON.stringify(dir)} in the manifest is the repository root itself; name a folder inside the repository`,
      );
    }
  });

  test('an explicit --dir may point outside the repository', () => {
    const repo = makeRepo();
    manifest(repo, { dir: '.verdicts' });
    const outside = mkdtempSync(path.join(tmpdir(), 'harness-verdict-out-'));
    const rec = run(repo, ['record', '--reviewer', 'gate', '--from', 'x', '--dir', outside], {
      readInput: () => Buffer.from('VERDICT: MERGE'),
    });
    expect(rec.code).toBe(0);
    expect(readdirSync(path.join(outside, branchSegment('main')))).toEqual(['gate.json']);
    expect(run(repo, ['check', '--require', 'gate', '--dir', outside]).code).toBe(0);
    rmSync(outside, { recursive: true, force: true });
  });

  test('an unusable section is a usage error', () => {
    const repo = makeRepo();
    manifest(repo, { dir: '.verdicts', accept: [] });
    expect(run(repo, ['check', '--require', 'gate']).code).toBe(2);
  });

  test('--dir overrides the manifest', () => {
    const repo = makeRepo();
    manifest(repo, { dir: '.elsewhere' });
    const result = record(repo, 'gate', 'VERDICT: MERGE\n');
    expect(result.code).toBe(0);
    expect(readdirSync(path.join(repo, '.verdicts'))).toHaveLength(1);
  });
});

describe('usage', () => {
  test('help, unknown action and unknown flag', () => {
    const repo = makeRepo();
    expect(run(repo, ['--help']).code).toBe(0);
    expect(run(repo, ['nope']).code).toBe(2);
    expect(run(repo, []).code).toBe(2);
    expect(run(repo, ['check', '--bogus']).code).toBe(2);
    expect(run(repo, ['record', '--reviewer']).code).toBe(2);
  });

  test('a directory that is not a repository is reported', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'harness-verdict-norepo-'));
    const result = run(dir, ['check', '--require', 'gate', '--dir', 'v']);
    rmSync(dir, { recursive: true, force: true });
    expect(result.code).toBe(2);
  });
});

describe('harness verdict through the main CLI', () => {
  test('dispatches record and check and lists itself in --help', async () => {
    const repo = makeRepo();
    const out: string[] = [];
    const io = {
      cwd: repo,
      read: () => null,
      spawn: () => {
        throw new Error('no spawn');
      },
      stdout: (l: string) => out.push(l),
      stderr: (l: string) => out.push(l),
      verdict: { readInput: () => Buffer.from('VERDICT: MERGE') },
    };
    expect(
      await runCli(
        ['verdict', 'record', '--reviewer', 'g', '--from', '-', '--dir', '.verdicts'],
        io,
      ),
    ).toBe(0);
    expect(await runCli(['verdict', '--dir', '.verdicts', 'check', '--require', 'g'], io)).toBe(0);
    expect(await runCli(['--help'], io)).toBe(0);
    expect(out.join('\n')).toContain('harness verdict <record|check>');
    for (const argv of [
      ['--dir', repo, 'verdict', 'check', '--require', 'g'],
      [`--dir=${repo}`, 'verdict', 'check', '--require', 'g'],
    ]) {
      out.length = 0;
      expect(await runCli(argv, io)).toBe(2);
      expect(out.join('\n')).toContain('--repo');
    }
  });
});
