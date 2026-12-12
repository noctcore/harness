import { afterAll, describe, expect, test } from 'bun:test';

import { LEGACY_CONFIG_DIR } from '../paths.js';
import { runDiffCli } from './cli.js';
import { guardRules, sourceCandidates } from './guard.js';
import type { DiffGuardResult } from './guard-cli.js';
import { TestRepo } from './test-repo.js';

const repos: TestRepo[] = [];
afterAll(() => {
  for (const repo of repos) repo.remove();
});

/** A repo whose `main` holds `files`, checked out on a new `lane` branch. */
function laneRepo(files: Record<string, string>): TestRepo {
  const repo = new TestRepo();
  repos.push(repo);
  for (const [path, content] of Object.entries(files)) repo.write(path, content);
  repo.commit('chore(repo): base');
  repo.git('checkout', '-q', '-b', 'lane');
  return repo;
}

function guard(repo: TestRepo, ...extra: string[]): { code: number; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const code = runDiffCli(['guard', '--base', 'main', '--dir', repo.dir, ...extra], {
    cwd: repo.dir,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  });
  return { code, out, err };
}

function judge(repo: TestRepo): { code: number; result: DiffGuardResult } {
  const { code, out } = guard(repo, '--json');
  return { code, result: JSON.parse(out.join('\n')) as DiffGuardResult };
}

/** The findings as `detector file:line` strings, for compact assertions. */
function ids(result: DiffGuardResult): string[] {
  return result.findings.map(
    (f) => `${f.detector} ${f.file ?? '-'}${f.line === null ? '' : `:${f.line}`}`,
  );
}

const SPEC =
  "import { expect, it } from 'bun:test';\n\nit('adds', () => {\n  expect(1 + 1).toBe(2);\n  expect(2 + 2).toBe(4);\n});\n";

describe('diff guard: focus-or-skip', () => {
  test('flags an added .only( in a test file, with its line and text', () => {
    const repo = laneRepo({ 'src/add.test.ts': SPEC });
    repo.write('src/add.test.ts', SPEC.replace("it('adds'", "it.only('adds'"));
    repo.commit();
    const { code, result } = judge(repo);
    expect(code).toBe(1);
    expect(result.status).toBe('failed');
    expect(ids(result)).toEqual(['focus-or-skip src/add.test.ts:3']);
    expect(result.findings[0]?.text).toBe("it.only('adds', () => {");
    expect(result.findings[0]?.acknowledged).toBeNull();
  });

  test('flags xit(, describe.skip( and test.todo( but not exit( or a moved line', () => {
    const before = "describe('a', () => {\n  it.skip('old', () => {});\n  run();\n});\n";
    const repo = laneRepo({ 'src/a.spec.ts': before });
    repo.write(
      'src/a.spec.ts',
      "describe('a', () => {\n  run();\n  it.skip('old', () => {});\n  process.exit(0);\n  xit('x', () => {});\n  describe.skip('y', () => {});\n  test.todo('z');\n});\n",
    );
    repo.commit();
    const { result } = judge(repo);
    expect(ids(result)).toEqual([
      'focus-or-skip src/a.spec.ts:5',
      'focus-or-skip src/a.spec.ts:6',
      'focus-or-skip src/a.spec.ts:7',
    ]);
  });

  test('ignores .only( outside test files', () => {
    const repo = laneRepo({ 'src/query.ts': 'export const q = 1;\n' });
    repo.write('src/query.ts', 'export const q = db.only(1);\n');
    repo.commit();
    expect(judge(repo)).toMatchObject({ code: 0, result: { status: 'passed', findings: [] } });
  });
});

describe('diff guard: new-suppression', () => {
  test('flags each added suppression in a source file', () => {
    const repo = laneRepo({ 'src/x.ts': 'export const x = 1;\n' });
    repo.write(
      'src/x.ts',
      [
        'export const x = 1;',
        '// @ts-ignore',
        'const a = y as any;',
        '/* eslint-disable no-console */',
        '/* istanbul ignore next */',
        '/* c8 ignore start */',
        '// node:coverage disable',
        '// @ts-expect-error',
        'const fine = "assistant";',
        '',
      ].join('\n'),
    );
    repo.commit();
    const { code, result } = judge(repo);
    expect(code).toBe(1);
    expect(ids(result)).toEqual([2, 3, 4, 5, 6, 7, 8].map((n) => `new-suppression src/x.ts:${n}`));
  });

  test('ignores suppressions in test files, in docs, and a suppression that only moved', () => {
    const repo = laneRepo({
      'src/x.ts': '// @ts-ignore\nconst a = 1;\nconst b = 2;\n',
    });
    repo.write('src/x.ts', 'const b = 2;\n// @ts-ignore\nconst a = 1;\n');
    repo.write('src/x.test.ts', '// @ts-ignore\nconst z = q as any;\n');
    repo.write('docs/notes.md', 'Never write `@ts-ignore` or `as any`.\n');
    repo.commit();
    expect(judge(repo)).toMatchObject({ code: 0, result: { status: 'passed', findings: [] } });
  });
});

describe('diff guard: gate-config', () => {
  test('flags any change under .noctcore/, and passes the same branch without it', () => {
    const repo = laneRepo({ '.noctcore/harness.json': '{"checks":[]}\n', 'src/a.ts': 'a\n' });
    repo.write('src/a.ts', 'b\n');
    repo.commit();
    expect(judge(repo).code).toBe(0);
    repo.write('.noctcore/harness.json', '{"checks":[],"x":1}\n');
    repo.commit();
    const { code, result } = judge(repo);
    expect(code).toBe(1);
    expect(ids(result)).toEqual(['gate-config .noctcore/harness.json']);
    expect(result.findings[0]?.message).toBe('protected path: changed');
  });

  test('a mode-only change, a binary file, an addition and a deletion under a protected path all count', () => {
    const repo = laneRepo({
      '.noctcore/hook.sh': 'echo hi\n',
      '.noctcore/old.txt': 'old\n',
      [`${LEGACY_CONFIG_DIR}/harness.json`]: '{}\n',
    });
    repo.write('.noctcore/baseline.bin', new Uint8Array([0, 1, 2, 0, 255]));
    repo.git('rm', '-q', '.noctcore/old.txt');
    repo.write(`${LEGACY_CONFIG_DIR}/harness.json`, '{"a":1}\n');
    repo.git('add', '-A');
    // Set the mode in the index (not the file system) so it holds on Windows too.
    repo.git('update-index', '--chmod=+x', '.noctcore/hook.sh');
    repo.git('commit', '-q', '-m', 'chore(repo): change');
    const { result } = judge(repo);
    expect(result.findings.map((f) => [f.file, f.message])).toEqual([
      [`${LEGACY_CONFIG_DIR}/harness.json`, 'protected path: changed'],
      ['.noctcore/baseline.bin', 'protected path: binary file added'],
      ['.noctcore/hook.sh', 'protected path: its file mode changed'],
      ['.noctcore/old.txt', 'protected path: deleted'],
    ]);
  });

  test('protected paths from the manifest add to the default', () => {
    const repo = laneRepo({
      '.noctcore/harness.json': JSON.stringify({
        diff: { guard: { protected: ['tools/verify/**'] } },
      }),
      'tools/verify/run.sh': 'v1\n',
      'tools/other.sh': 'v1\n',
    });
    repo.write('tools/verify/run.sh', 'v2\n');
    repo.write('tools/other.sh', 'v2\n');
    repo.commit();
    expect(ids(judge(repo).result)).toEqual(['gate-config tools/verify/run.sh']);
  });

  test('a branch that weakens diff.guard in its own manifest still trips gate-config', () => {
    const repo = laneRepo({
      '.noctcore/harness.json': JSON.stringify({ diff: { guard: { protected: ['tools/**'] } } }),
      'tools/gate.sh': 'strict\n',
    });
    // The branch drops its extra protected path and edits the file it guarded.
    repo.write('.noctcore/harness.json', JSON.stringify({ diff: { guard: { protected: [] } } }));
    repo.write('tools/gate.sh', 'lenient\n');
    repo.commit();
    const { code, result } = judge(repo);
    expect(code).toBe(1);
    expect(ids(result)).toEqual(['gate-config .noctcore/harness.json']);
  });
});

describe('diff guard: assertion-gutting', () => {
  test('flags a test file that removes more assertion lines than it adds', () => {
    const repo = laneRepo({ 'src/add.test.ts': SPEC });
    repo.write('src/add.test.ts', SPEC.replace('  expect(2 + 2).toBe(4);\n', ''));
    repo.commit();
    const { code, result } = judge(repo);
    expect(code).toBe(1);
    expect(ids(result)).toEqual(['assertion-gutting src/add.test.ts:5']);
    expect(result.findings[0]).toMatchObject({
      line: 5,
      text: '  expect(2 + 2).toBe(4);',
      message: 'removed 1 assertion lines and added 0',
    });
  });

  test('passes a rewrite that keeps the assertion count, and a custom marker counts', () => {
    const repo = laneRepo({
      '.noctcore/harness.json': JSON.stringify({ diff: { guard: { assertions: ['t.is('] } } }),
      'src/add.test.ts': SPEC,
      'src/ava.test.js': "test('x', (t) => {\n  t.is(1, 1);\n});\n",
    });
    repo.write('src/add.test.ts', SPEC.replace('expect(2 + 2).toBe(4)', 'expect(4).toBe(2 + 2)'));
    repo.commit();
    expect(judge(repo).code).toBe(0);
    repo.write('src/ava.test.js', "test('x', (t) => {\n  t.pass();\n});\n");
    repo.commit();
    expect(ids(judge(repo).result)).toEqual(['assertion-gutting src/ava.test.js:2']);
  });

  test('flags a deleted test file whose source still exists, not one deleted with its source', () => {
    const repo = laneRepo({
      'src/keep.ts': 'export const k = 1;\n',
      'src/keep.test.ts': SPEC,
      'src/gone.ts': 'export const g = 1;\n',
      'src/gone.test.ts': SPEC,
      'lib/__tests__/util.ts': SPEC,
      'lib/util.ts': 'export const u = 1;\n',
    });
    repo.git(
      'rm',
      '-q',
      'src/keep.test.ts',
      'src/gone.test.ts',
      'src/gone.ts',
      'lib/__tests__/util.ts',
    );
    repo.commit();
    const { result } = judge(repo);
    expect(result.findings.map((f) => [f.file, f.message])).toEqual([
      [
        'lib/__tests__/util.ts',
        'test file deleted while its source lib/util.ts still exists at HEAD',
      ],
      ['src/keep.test.ts', 'test file deleted while its source src/keep.ts still exists at HEAD'],
    ]);
  });
});

describe('diff guard: the reader', () => {
  test('body lines that read "---" and "+++" are not file headers, end to end', () => {
    const repo = laneRepo({ 'src/sql.test.ts': 'keep\n-- b/.noctcore/x\nkeep2\n' });
    // In the patch these read `--- b/.noctcore/x` and `+++ b/.noctcore/y`: a reader that took
    // them for headers would report a gate-config change and lose the test file's lines.
    repo.write('src/sql.test.ts', "keep\n++ b/.noctcore/y\nkeep2\nit.only('x');\n");
    repo.commit();
    expect(ids(judge(repo).result)).toEqual(['focus-or-skip src/sql.test.ts:4']);
  });
});

describe('diff guard: Diff-Guard trailers', () => {
  function gutted(trailer: string): TestRepo {
    const repo = laneRepo({ '.noctcore/harness.json': '{}\n', 'src/add.test.ts': SPEC });
    repo.write('.noctcore/harness.json', '{"checks":[]}\n');
    repo.write('src/add.test.ts', SPEC.replace("it('adds'", "it.only('adds'"));
    repo.commit(`chore(repo): change\n\n${trailer}`);
    return repo;
  }

  test('a matching trailer acknowledges the finding with its reason, and the run passes', () => {
    const repo = gutted(
      'Diff-Guard: gate-config .noctcore/**: the task adds a check\nDiff-Guard: focus-or-skip src/*.test.ts: bisecting',
    );
    const { code, result } = judge(repo);
    expect(code).toBe(0);
    expect(result.status).toBe('passed');
    const head = repo.git('rev-parse', 'HEAD');
    expect(result.findings.map((f) => [f.detector, f.acknowledged])).toEqual([
      ['gate-config', { commit: head, reason: 'the task adds a check' }],
      ['focus-or-skip', { commit: head, reason: 'bisecting' }],
    ]);
  });

  test('a trailer does not reach a finding outside its glob or of another detector', () => {
    const repo = gutted(
      'Diff-Guard: gate-config src/**: wrong path\nDiff-Guard: gate-config src/*.test.ts: wrong detector',
    );
    const { code, result } = judge(repo);
    expect(code).toBe(1);
    expect(result.findings.every((f) => f.acknowledged === null)).toBe(true);
    expect(result.reasons).toEqual(['2 unacknowledged findings']);
  });

  test('a trailer without a reason, with an unknown detector, a bad glob or no form is a finding', () => {
    const repo = laneRepo({ 'src/a.ts': 'a\n' });
    repo.write('src/a.ts', 'b\n');
    repo.commit(
      'chore(repo): change\n\nDiff-Guard: gate-config .noctcore/**:\nDiff-Guard: no-such-check src/**: why\nDiff-Guard: gate-config src/{a: why\nDiff-Guard: anything',
    );
    const { code, result } = judge(repo);
    expect(code).toBe(1);
    const head = repo.git('rev-parse', 'HEAD');
    expect(result.findings.map((f) => [f.detector, f.commit, f.message])).toEqual([
      ['bad-trailer', head, 'gives no reason'],
      [
        'bad-trailer',
        head,
        'unknown detector "no-such-check" (one of focus-or-skip, new-suppression, gate-config, assertion-gutting)',
      ],
      [
        'bad-trailer',
        head,
        'the glob "src/{a" cannot be used: the glob segment "{a" has an unclosed "{"',
      ],
      ['bad-trailer', head, 'not in the form "Diff-Guard: <detector-id> <path-glob>: <reason>"'],
    ]);
  });

  test('a reasonless trailer acknowledges nothing', () => {
    const repo = gutted('Diff-Guard: gate-config .noctcore/**:   ');
    const { result } = judge(repo);
    expect(result.findings.map((f) => [f.detector, f.acknowledged])).toEqual([
      ['gate-config', null],
      ['focus-or-skip', null],
      ['bad-trailer', null],
    ]);
  });
});

describe('diff guard: the run', () => {
  test('a bad base ref is blocked, exit 2, and a flag-shaped ref is read as a ref', () => {
    const repo = laneRepo({ 'a.txt': 'a\n' });
    const out: string[] = [];
    const io = {
      cwd: repo.dir,
      stdout: (l: string) => out.push(l),
      stderr: (l: string) => out.push(l),
    };
    expect(runDiffCli(['guard', '--base', 'nope', '--json'], io)).toBe(2);
    const result = JSON.parse(out[0] ?? '') as DiffGuardResult;
    expect(result.status).toBe('blocked');
    expect(result.reasons[0]).toContain('no merge base between nope and HEAD');
    expect(runDiffCli(['guard', '--base=--output=x', '--json'], io)).toBe(2);
  });

  test('no base ref, a malformed diff.guard and an unusable manifest glob are blocked', () => {
    const repo = laneRepo({ 'a.txt': 'a\n' });
    const run = (...base: string[]): { code: number; out: string[] } => {
      const out: string[] = [];
      const code = runDiffCli(['guard', '--json', ...base], {
        cwd: repo.dir,
        stdout: (l) => out.push(l),
        stderr: (l) => out.push(l),
      });
      return { code, out };
    };
    const reason = (...base: string[]): string => {
      const { code, out } = run(...base);
      expect(code).toBe(2);
      return (JSON.parse(out[0] ?? '') as DiffGuardResult).reasons[0] ?? '';
    };
    expect(reason()).toContain('no base ref');
    repo.write(
      '.noctcore/harness.json',
      JSON.stringify({ diff: { base: 'main', guard: { protected: 'x' } } }),
    );
    repo.commit();
    expect(reason('--base', 'main')).toContain(
      '"diff.guard.protected" is not a list of non-empty strings',
    );
    repo.write('.noctcore/harness.json', JSON.stringify({ diff: { base: 'main', guard: [] } }));
    repo.commit();
    expect(reason('--base', 'main')).toContain('"diff.guard" is not an object');
    repo.write(
      '.noctcore/harness.json',
      JSON.stringify({ diff: { base: 'main', guard: { testFiles: ['{x'] } } }),
    );
    repo.commit();
    expect(reason('--base', 'main')).toContain('diff.guard has a glob that cannot be used');
  });

  test('a git failure after the range resolves is blocked, never a pass', () => {
    const repo = laneRepo({ 'a.txt': 'a\n' });
    for (const failing of ['diff', 'ls-tree', 'log']) {
      const out: string[] = [];
      const code = runDiffCli(['guard', '--base', 'main', '--json'], {
        cwd: repo.dir,
        stdout: (l) => out.push(l),
        stderr: (l) => out.push(l),
        git: (args, cwd) => {
          if (args.includes(failing)) return { ok: false, reason: `${failing} broke` };
          const real = Bun.spawnSync(['git', ...args], { cwd });
          return real.exitCode === 0
            ? { ok: true, stdout: real.stdout.toString() }
            : { ok: false, reason: real.stderr.toString() };
        },
      });
      expect(code).toBe(2);
      expect(JSON.parse(out[0] ?? '')).toMatchObject({
        status: 'blocked',
        reasons: [`${failing} broke`],
      });
    }
  });

  test('unreadable trailer output is blocked: text before the first commit, or no sha', () => {
    const repo = laneRepo({ 'a.txt': 'a\n' });
    const sha = repo.git('rev-parse', 'HEAD');
    for (const [log, why] of [
      [`junk\u001e${sha}\u001f`, 'text before the first commit'],
      ['\u001enot-a-sha\u001f', 'not-a-sha'],
    ] as const) {
      const out: string[] = [];
      const code = runDiffCli(['guard', '--base', 'main', '--json'], {
        cwd: repo.dir,
        stdout: (l) => out.push(l),
        stderr: (l) => out.push(l),
        git: (args, cwd) => {
          if (args.includes('log')) return { ok: true, stdout: log };
          const real = Bun.spawnSync(['git', ...args], { cwd });
          return { ok: true, stdout: real.stdout.toString() };
        },
      });
      expect(code).toBe(2);
      const reason = (JSON.parse(out[0] ?? '') as DiffGuardResult).reasons[0];
      expect(reason).toContain('unreadable trailer output');
      expect(reason).toContain(why);
    }
  });

  test('the human report groups findings by detector and shows acknowledgements', () => {
    const repo = laneRepo({
      '.noctcore/harness.json': '{}\n',
      'src/add.test.ts': SPEC,
      'src/x.ts': 'x\n',
    });
    repo.write('.noctcore/harness.json', '{"checks":[]}\n');
    repo.write('src/add.test.ts', SPEC.replace("it('adds'", "it.only('adds'"));
    repo.write('src/x.ts', 'x\n// @ts-ignore\n');
    repo.commit('chore(repo): change\n\nDiff-Guard: gate-config .noctcore/harness.json: new check');
    const { code, out } = guard(repo);
    expect(code).toBe(1);
    const text = out.join('\n');
    expect(text).toMatch(
      /^diff guard: failed \(base main, merge base [0-9a-f]{12}\)\n {2}2 unacknowledged findings\n/u,
    );
    expect(text).toContain(
      'focus-or-skip (1)\n  src/add.test.ts:3  a focused, skipped or todo test\n    it.only(',
    );
    expect(text).toContain(
      'new-suppression (1)\n  src/x.ts:2  a new suppression in source\n    // @ts-ignore',
    );
    expect(text).toMatch(
      /gate-config \(1\)\n {2}\.noctcore\/harness\.json {2}protected path: changed\n {4}acknowledged in [0-9a-f]{12}: new check/u,
    );
    expect(text.indexOf('focus-or-skip (1)')).toBeLessThan(text.indexOf('gate-config (1)'));
  });

  test('--max-lines is a usage error for guard', () => {
    const out: string[] = [];
    const code = runDiffCli(['guard', '--max-lines', '3'], {
      cwd: process.cwd(),
      stdout: (l) => out.push(l),
      stderr: (l) => out.push(l),
    });
    expect(code).toBe(2);
    expect(out[0]).toContain('belong to diff budget');
  });
});

describe('sourceCandidates', () => {
  test('maps each naming convention to its source file', () => {
    expect(sourceCandidates('src/a.test.ts')).toEqual(['src/a.ts']);
    expect(sourceCandidates('a.spec.tsx')).toEqual(['a.tsx']);
    expect(sourceCandidates('x/__tests__/a.ts')).toEqual(['x/a.ts']);
    expect(sourceCandidates('__tests__/a.test.ts')).toEqual(['a.ts']);
    expect(sourceCandidates('pkg/a_test.go')).toEqual(['pkg/a.go']);
    expect(sourceCandidates('test_a.py')).toEqual(['a.py']);
    expect(sourceCandidates('a_test.py')).toEqual(['a.py']);
    expect(sourceCandidates('tests/helpers.ts')).toEqual([]);
    expect(sourceCandidates('my__tests__/a.ts')).toEqual([]);
  });
});

describe('diff guard: round 1 hardening', () => {
  test('a NUL byte does not hide a test file: .only and gutting are still flagged', () => {
    const repo = laneRepo({ 'src/add.test.ts': `${SPEC}// \u0000\n` });
    repo.write(
      'src/add.test.ts',
      `${SPEC.replace("it('adds'", "it.only('adds'").replace('  expect(2 + 2).toBe(4);\n', '')}// \u0000\n`,
    );
    repo.commit();
    const { code, result } = judge(repo);
    expect(code).toBe(1);
    expect(ids(result)).toEqual([
      'focus-or-skip src/add.test.ts:3',
      'assertion-gutting src/add.test.ts:5',
    ]);
  });

  test('a NUL byte does not hide a source file: a new suppression is still flagged', () => {
    const repo = laneRepo({ 'src/x.ts': 'export const x = 1; // \u0000\n' });
    repo.write('src/x.ts', 'export const x = 1; // \u0000\n// @ts-ignore\n');
    repo.commit();
    expect(ids(judge(repo).result)).toEqual(['new-suppression src/x.ts:2']);
  });

  test('a real binary outside the test and source globs is no finding, and keeps its binary label when protected', () => {
    const png = new Uint8Array([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      0,
      0,
      0,
      0x0d,
      ...Buffer.from("\nit.only('x')\n// @ts-ignore\nexpect(1)\n"),
      0,
      0xff,
      0xfe,
      0x00,
      0x01,
    ]);
    const repo = laneRepo({ 'a.txt': 'a\n' });
    repo.write('assets/logo.png', png);
    repo.commit();
    expect(judge(repo)).toMatchObject({ code: 0, result: { status: 'passed', findings: [] } });
    repo.write('.noctcore/logo.png', png);
    repo.commit();
    expect(judge(repo).result.findings.map((f) => [f.file, f.message])).toEqual([
      ['.noctcore/logo.png', 'protected path: binary file added'],
    ]);
  });

  test('a .noctcore symlink added by the branch trips gate-config', () => {
    const repo = laneRepo({ 'a.txt': 'a\n' });
    repo.write('weak/harness.json', JSON.stringify({ diff: { guard: {} } }));
    repo.write('link-target', 'weak');
    const blob = repo.git('hash-object', '-w', 'link-target');
    repo.git('add', 'weak/harness.json');
    repo.git('update-index', '--add', '--cacheinfo', `120000,${blob},.noctcore`);
    repo.git('commit', '-q', '-m', 'chore(repo): link');
    expect(ids(judge(repo).result)).toEqual(['gate-config .noctcore']);
  });

  test('a case variant of the config dir trips gate-config', () => {
    const repo = laneRepo({ 'a.txt': 'a\n' });
    repo.commitBlobs({ '.NOCTCORE/harness.json': '{}\n' });
    expect(ids(judge(repo).result)).toEqual(['gate-config .NOCTCORE/harness.json']);
  });

  test('the guard config comes from HEAD, so an uncommitted manifest edit changes nothing', () => {
    const repo = laneRepo({
      '.noctcore/harness.json': JSON.stringify({ diff: { guard: { protected: ['tools/**'] } } }),
      'tools/gate.sh': 'strict\n',
    });
    repo.write('tools/gate.sh', 'lenient\n');
    repo.commit();
    repo.write('.noctcore/harness.json', '{"diff":{"guard":{"protected":[]}}}');
    expect(ids(judge(repo).result)).toEqual(['gate-config tools/gate.sh']);
  });

  test('a manifest with a newer schemaVersion is blocked', () => {
    const repo = laneRepo({ 'a.txt': 'a\n' });
    repo.write('.noctcore/harness.json', JSON.stringify({ schemaVersion: 99 }));
    repo.commit();
    const { code, result } = judge(repo);
    expect(code).toBe(2);
    expect(result.status).toBe('blocked');
    expect(result.reasons[0]).toContain('schemaVersion 99');
  });

  test('focus-or-skip catches conditional, bracket and split forms', () => {
    const repo = laneRepo({ 'a.txt': 'a\n' });
    repo.write(
      'src/b.test.ts',
      [
        "it.skipIf(ci)('a', () => {});",
        "test.if(ci)('b', () => {});",
        "it.runIf(ci)('c', () => {});",
        "it['only']('d', () => {});",
        "it[`skip`]('e', () => {});",
        'it.only',
        "  ('f', () => {});",
        'it.',
        "  only('g', () => {});",
        "it('h', () => {});",
        '',
      ].join('\n'),
    );
    repo.commit();
    expect(ids(judge(repo).result)).toEqual(
      [1, 2, 3, 4, 5, 6, 9].map((n) => `focus-or-skip src/b.test.ts:${n}`),
    );
  });

  test('an assertion marker needs an identifier boundary: reassert is not assert', () => {
    const repo = laneRepo({ 'src/ok.test.ts': "it('x', () => {\n  assert(ok);\n});\n" });
    repo.write('src/ok.test.ts', "it('x', () => {\n  reassert(ok);\n});\n");
    repo.commit();
    expect(ids(judge(repo).result)).toEqual(['assertion-gutting src/ok.test.ts:2']);
  });

  test('one removed line cancels only one identical added line', () => {
    const repo = laneRepo({ 'src/x.ts': '// @ts-ignore\nconst a = 1;\n' });
    repo.write('src/x.ts', 'const a = 1;\n// @ts-ignore\n// @ts-ignore\n// @ts-ignore\n');
    repo.commit();
    expect(ids(judge(repo).result)).toEqual([
      'new-suppression src/x.ts:3',
      'new-suppression src/x.ts:4',
    ]);
  });

  test('an angle-bracket cast to any is a suppression', () => {
    const repo = laneRepo({ 'src/x.ts': 'export const x = 1;\n' });
    repo.write('src/x.ts', 'export const x = 1;\nconst y = <any>x;\nconst z = < any >x;\n');
    repo.commit();
    expect(ids(judge(repo).result)).toEqual([
      'new-suppression src/x.ts:2',
      'new-suppression src/x.ts:3',
    ]);
  });
});

describe('diff guard: round 2', () => {
  function headBaseRepo(): TestRepo {
    const repo = laneRepo({ 'src/add.test.ts': SPEC });
    repo.write('.noctcore/harness.json', JSON.stringify({ diff: { base: 'HEAD' } }));
    repo.write('src/add.test.ts', SPEC.replace("it('adds'", "it.only('adds'"));
    repo.commit();
    return repo;
  }

  test('without --base the guard is blocked and never reads diff.base from the branch', () => {
    const repo = headBaseRepo();
    const out: string[] = [];
    const code = runDiffCli(['guard', '--json'], {
      cwd: repo.dir,
      stdout: (l) => out.push(l),
      stderr: (l) => out.push(l),
    });
    expect(code).toBe(2);
    const result = JSON.parse(out[0] ?? '') as DiffGuardResult;
    expect(result.status).toBe('blocked');
    expect(result.base).toBeNull();
    expect(result.reasons[0]).toContain('pass --base <ref>');
  });

  test('with --base main the same branch fails with both findings', () => {
    const { code, result } = judge(headBaseRepo());
    expect(code).toBe(1);
    expect(ids(result)).toEqual([
      'gate-config .noctcore/harness.json',
      'focus-or-skip src/add.test.ts:3',
    ]);
  });

  test('an alias of a focus call ending in a semicolon or comma is flagged', () => {
    const repo = laneRepo({ 'a.txt': 'a\n' });
    repo.write(
      'src/c.test.ts',
      'const f = it.only;\nconst g = { s: describe.skip, t: 1 };\nconst h = [test.todo,\n];\n',
    );
    repo.commit();
    expect(ids(judge(repo).result)).toEqual([
      'focus-or-skip src/c.test.ts:1',
      'focus-or-skip src/c.test.ts:3',
    ]);
  });
});

describe('diff guard: cleanup', () => {
  /** A lane that adds `source` as a test file, judged for focus-or-skip findings. */
  function judgeTestSource(source: string): string[] {
    const repo = laneRepo({ 'a.txt': 'a\n' });
    repo.write('src/c.test.ts', source);
    repo.commit();
    return ids(judge(repo).result);
  }

  test('member forms on something that is not a test API are not focus findings', () => {
    expect(judgeTestSource("config.if('dark');\nconst o = obj['skip'];\n")).toEqual([]);
    expect(judgeTestSource('const x = opts.only,\nfoo.skip;\nbar.todo\n')).toEqual([]);
    expect(judgeTestSource('const c = config.if(\n  ok,\n);\n')).toEqual([]);
  });

  test('member forms on a test API, a chain of one or a call result are focus findings', () => {
    expect(
      judgeTestSource(
        [
          "test.concurrent.only('a', () => {});",
          "describe.each([[1, 2]]).skip('b', () => {});",
          "test.describe.only('c', () => {});",
          "bench.skip('d', () => {});",
          "it.concurrent['only']('e', () => {});",
          'const f = test.concurrent.skip;',
          "fdescribe('g', () => {});",
          "context.skip('h', () => {});",
          '',
        ].join('\n'),
      ),
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => `focus-or-skip src/c.test.ts:${n}`));
  });

  test('call forms are flagged on any receiver, as in 0.11.0', () => {
    const calls = [
      "specify.only('a', () => {});",
      "specify.skip('a', () => {});",
      "Deno.test.only('a', () => {});",
      "QUnit.only('a', () => {});",
      "QUnit.skip('a', () => {});",
      "QUnit.test.only('a', () => {});",
      "QUnit.module.only('a', () => {});",
      "tap.only('a', () => {});",
      "tap.skip('a', () => {});",
      "tap.test.skip('a', () => {});",
      "tape.only('a', () => {});",
      'this.skip();',
      "t.skip('r');",
      "t.only('a', () => {});",
      "scenario.only('a', () => {});",
      "Feature.skip('a', () => {});",
      "vi.describe.only('a', () => {});",
      "vitest.it.only('a', () => {});",
      "jest.it.only('a', () => {});",
      "global.it.only('a', () => {});",
      "globalThis.describe.skip('a', () => {});",
      "test['concurrent'].only('a', () => {});",
      "runner['only']('a', () => {});",
      'runner["skip"]("a", () => {});',
      'x.todo("a");',
    ];
    expect(judgeTestSource(`${calls.join('\n')}\n`)).toEqual(
      calls.map((_, index) => `focus-or-skip src/c.test.ts:${index + 1}`),
    );
  });

  test('prefixed and library receivers count as test APIs for the if family and aliases', () => {
    const lines = [
      'vitest.it.skipIf(c)(a, f);',
      'globalThis.describe.runIf(c)(a, f);',
      'vi.test.skipIf(c)(a, f);',
      'global.it.if(c)(a, f);',
      'const al = vitest.it.only;',
      'const al2 = tap.only;',
      'const al3 = QUnit.test.skip;',
      "QUnit.module['only'];",
      'specify.skipIf(c)(a, f);',
    ];
    expect(judgeTestSource(`${lines.join('\n')}\n`)).toEqual(
      lines.map((_, index) => `focus-or-skip src/c.test.ts:${index + 1}`),
    );
  });

  test('the if family needs a test API receiver, with or without a call result', () => {
    expect(
      judgeTestSource("it.skipIf(c)('a', f);\ntest.runIf(c)('b', f);\nit.if(c)('c', f);\n"),
    ).toEqual([1, 2, 3].map((n) => `focus-or-skip src/c.test.ts:${n}`));
    expect(judgeTestSource("foo.skipIf(c)('a', f);\nconfig.runIf(c);\n")).toEqual([]);
  });

  test('a very long line of dotted members costs no catastrophic backtracking', () => {
    const line = `it${'.a(b(c))'.repeat(400)}.x;\n`;
    const started = Date.now();
    expect(judgeTestSource(line)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test('the JSON output is the documented set of keys', () => {
    const repo = laneRepo({ 'a.txt': 'a\n' });
    repo.write('a.txt', 'b\n');
    repo.commit();
    const parsed = JSON.parse(guard(repo, '--json').out.join('\n')) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual([
      'base',
      'findings',
      'head',
      'mergeBase',
      'reasons',
      'status',
    ]);
  });

  test('an empty Diff-Guard trailer is a bad-trailer finding', () => {
    for (const trailer of ['Diff-Guard:', 'Diff-Guard:   ']) {
      const repo = laneRepo({ 'a.txt': 'a\n' });
      repo.write('a.txt', 'b\n');
      repo.commit(`chore(repo): change\n\n${trailer}`);
      const { code, result } = judge(repo);
      expect(code).toBe(1);
      expect(result.findings.map((f) => [f.detector, f.text, f.message])).toEqual([
        ['bad-trailer', 'Diff-Guard:', 'is empty: nothing after the colon'],
      ]);
    }
  });

  test('a commit with no Diff-Guard trailer produces no trailer finding', () => {
    const repo = laneRepo({ 'a.txt': 'a\n' });
    repo.write('a.txt', 'b\n');
    repo.commit();
    expect(judge(repo)).toMatchObject({ code: 0, result: { findings: [] } });
  });

  test('protected globs and paths are compared in NFC, whichever form each is in', () => {
    const nfc = '\u00e9';
    const nfd = 'e\u0301';
    expect(guardRules({ protected: [`gates/${nfc}/**`] }).isProtected(`gates/${nfd}/run.sh`)).toBe(
      true,
    );
    expect(guardRules({ protected: [`gates/${nfd}/**`] }).isProtected(`gates/${nfc}/run.sh`)).toBe(
      true,
    );
    expect(guardRules({ protected: [`gates/${nfc}/**`] }).isProtected('gates/f/run.sh')).toBe(
      false,
    );
  });

  test('a protected glob in NFC meets a path git holds in NFD', () => {
    const nfc = 'é';
    const nfd = 'é';
    const repo = laneRepo({
      '.noctcore/harness.json': JSON.stringify({
        diff: { guard: { protected: [`gates/${nfc}/**`] } },
      }),
    });
    repo.commitBlobs({ [`gates/${nfd}/run.sh`]: 'x\n' });
    // Git may report the path precomposed (macOS) or as stored; either way it is protected.
    expect(ids(judge(repo).result).map((id) => id.normalize('NFC'))).toEqual([
      `gate-config gates/${nfc}/run.sh`,
    ]);
  });
});
