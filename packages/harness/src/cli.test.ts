import { spawnSync as nodeSpawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { spawnSync } from 'cross-spawn';

import { type CliIO, nodeIO, runCli } from './cli.js';
import type { SpawnResult } from './run.js';

interface Harness {
  io: CliIO;
  out: string[];
  err: string[];
  readPaths: string[];
}

function harness(overrides: Partial<CliIO> = {}): Harness {
  const out: string[] = [];
  const err: string[] = [];
  const readPaths: string[] = [];
  const io: CliIO = {
    cwd: path.resolve('/repo'),
    read: (p) => {
      readPaths.push(p);
      return null;
    },
    spawn: (): SpawnResult => ({ status: 0, signal: null, stdout: '', stderr: '' }),
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
    ...overrides,
  };
  return { io, out, err, readPaths };
}

function manifest(checks: unknown[], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ ...extra, checks });
}

const CURRENT_MANIFEST = path.join('.noctcore', 'harness.json');
const LEGACY_MANIFEST = path.join('.nightcore', 'harness.json');

/** A reader that serves `body` at the default `.noctcore/harness.json` only. */
function atDefaultManifest(body: string): CliIO['read'] {
  return (p) => (p.endsWith(CURRENT_MANIFEST) ? body : null);
}

describe('runCli — flags', () => {
  test('--help prints usage and exits 0', () => {
    const h = harness();
    expect(runCli(['--help'], h.io)).toBe(0);
    expect(h.out.join('\n')).toContain('Usage:');
  });

  test('--version prints the package version and exits 0', () => {
    const h = harness();
    expect(runCli(['--version'], h.io)).toBe(0);
    // Matches the version the package.json declares.
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string;
    };
    expect(h.out[0]).toBe(pkg.version);
  });

  test('an unknown subcommand is a usage error (exit 2)', () => {
    const h = harness();
    expect(runCli(['frobnicate'], h.io)).toBe(2);
    expect(h.err.join('\n')).toContain('Unknown command');
  });

  test('--help documents the lint-meta subcommand', () => {
    const h = harness();
    expect(runCli(['--help'], h.io)).toBe(0);
    expect(h.out.join('\n')).toContain('lint-meta');
    expect(h.out.join('\n')).toContain('--registry');
  });
});

describe('runCli check — opt-in-by-presence', () => {
  test('an absent manifest exits 0 with a friendly note', () => {
    const h = harness();
    expect(runCli(['check'], h.io)).toBe(0);
    expect(h.out.join('\n')).toContain('No structure lock configured');
  });

  test('--dir resolves the manifest under the target directory', () => {
    const h = harness();
    runCli(['check', '--dir', '/some/where'], h.io);
    expect(h.readPaths[0]).toBe(
      path.join(path.resolve('/some/where'), '.noctcore', 'harness.json'),
    );
  });

  test('an absent manifest with --json emits a passing result', () => {
    const h = harness();
    expect(runCli(['check', '--json'], h.io)).toBe(0);
    expect(JSON.parse(h.out[0] ?? '')).toEqual({ passed: true, checks: [] });
  });
});

describe('runCli check — --manifest points CI at a bundle copy (#325)', () => {
  /** Records every path read while still returning a valid (empty) manifest. */
  function recordingHarness(): Harness {
    const h = harness();
    const read = h.io.read;
    h.io.read = (p) => {
      read(p);
      return manifest([]);
    };
    return h;
  }

  test('--manifest resolves against --dir and is the file read', () => {
    const h = recordingHarness();
    runCli(
      ['check', '--dir', '/repo', '--manifest', '.nightcore/export/portable-lock/harness.json'],
      h.io,
    );
    expect(h.readPaths[0]).toBe(
      path.resolve('/repo', '.nightcore/export/portable-lock/harness.json'),
    );
  });

  test('--manifest=<path> (equals form) works too', () => {
    const h = recordingHarness();
    runCli(['check', '--dir', '/repo', '--manifest=bundle/harness.json'], h.io);
    expect(h.readPaths[0]).toBe(path.resolve('/repo', 'bundle/harness.json'));
  });

  test('an ABSENT explicit manifest reds the build (fail-closed, never a silent pass)', () => {
    const h = harness();
    expect(runCli(['check', '--manifest', 'bundle/harness.json'], h.io)).toBe(1);
    expect(h.err.join('\n')).toContain('Cannot read the manifest at');
  });

  test('an UNPARSEABLE explicit manifest reds the build', () => {
    const h = harness({ read: () => '{ not json' });
    expect(runCli(['check', '--manifest', 'bundle/harness.json'], h.io)).toBe(1);
    expect(h.err.join('\n')).toContain('Cannot read the manifest at');
  });

  test('an absent DEFAULT manifest still exits 0 (opt-in-by-presence is unchanged)', () => {
    const h = harness();
    expect(runCli(['check'], h.io)).toBe(0);
  });

  test('a parseable explicit manifest with no checks is nothing to enforce (exit 0)', () => {
    const h = harness({ read: () => '{ "schemaVersion": 1 }' });
    expect(runCli(['check', '--manifest', 'bundle/harness.json'], h.io)).toBe(0);
  });

  test('the explicit manifest’s checks run — including a translated npx lint-meta command', () => {
    const commands: string[] = [];
    const h = harness({
      read: () =>
        manifest([
          {
            name: 'folder-per-component',
            kind: 'lint-meta',
            command:
              'npx --yes @noctcore/harness@0.2.0 lint-meta --registry .nightcore/export/portable-lock/lint-meta/registry.ts',
          },
        ]),
      spawn: (program, args) => {
        commands.push([program, ...args].join(' '));
        return { status: 1, signal: null, stdout: '[ERROR] folder-per-component', stderr: '' };
      },
    });
    expect(runCli(['check', '--manifest', 'bundle/harness.json'], h.io)).toBe(1);
    expect(commands).toEqual([
      'npx --yes @noctcore/harness@0.2.0 lint-meta --registry .nightcore/export/portable-lock/lint-meta/registry.ts',
    ]);
  });
});

describe('runCli check: the .nightcore/ fallback', () => {
  const passing = manifest([{ name: 'lint', kind: 'lint-plugin', command: 'npx eslint .' }]);
  const at =
    (files: Record<string, string>): CliIO['read'] =>
    (p) => {
      for (const [rel, body] of Object.entries(files)) if (p.endsWith(rel)) return body;
      return null;
    };

  test('only .noctcore/harness.json: it runs, with no warning', () => {
    const h = harness({ read: at({ [CURRENT_MANIFEST]: passing }) });
    expect(runCli(['check'], h.io)).toBe(0);
    expect(h.out.join('\n')).toContain('Structure lock passed');
    expect(h.err).toEqual([]);
  });

  test('only .nightcore/harness.json: it still runs, with one deprecation warning', () => {
    const h = harness({ read: at({ [LEGACY_MANIFEST]: passing }) });
    expect(runCli(['check'], h.io)).toBe(0);
    expect(h.out.join('\n')).toContain('Structure lock passed');
    expect(h.err).toHaveLength(1);
    expect(h.err[0]).toContain('Deprecated: read .nightcore/harness.json');
    expect(h.err[0]).toContain('Move it to .noctcore/harness.json');
    expect(h.err[0]).toContain('1.0');
  });

  test('only the legacy manifest with --json: stdout stays one JSON document', () => {
    const h = harness({ read: at({ [LEGACY_MANIFEST]: passing }) });
    expect(runCli(['check', '--json'], h.io)).toBe(0);
    expect(h.out).toHaveLength(1);
    expect(JSON.parse(h.out[0] ?? '')).toMatchObject({ passed: true });
    expect(h.err.join('\n')).toContain('Deprecated: read .nightcore/harness.json');
  });

  test('both manifests: exit 1 naming both, and no check runs', () => {
    let spawned = 0;
    const h = harness({
      read: at({ [CURRENT_MANIFEST]: passing, [LEGACY_MANIFEST]: passing }),
      spawn: () => {
        spawned += 1;
        return { status: 0, signal: null, stdout: '', stderr: '' };
      },
    });
    expect(runCli(['check'], h.io)).toBe(1);
    expect(spawned).toBe(0);
    const err = h.err.join('\n');
    expect(err).toContain('Found both .noctcore/harness.json and .nightcore/harness.json');
    expect(err).toContain('delete .nightcore/harness.json');
  });

  test('neither manifest: exit 0, nothing to enforce, no warning', () => {
    const h = harness();
    expect(runCli(['check'], h.io)).toBe(0);
    expect(h.out.join('\n')).toContain('No structure lock configured');
    expect(h.err).toEqual([]);
  });

  test('an explicit --manifest never consults the default or legacy paths', () => {
    const h = harness({
      read: at({ [path.join('bundle', 'harness.json')]: passing, [LEGACY_MANIFEST]: passing }),
    });
    expect(runCli(['check', '--manifest', 'bundle/harness.json'], h.io)).toBe(0);
    expect(h.err).toEqual([]);
  });
});

describe('runCli check — schemaVersion gate', () => {
  test('a newer MAJOR reds the build with an upgrade message', () => {
    const h = harness({ read: atDefaultManifest(manifest([], { schemaVersion: 2 })) });
    expect(runCli(['check'], h.io)).toBe(1);
    expect(h.err.join('\n')).toContain('upgrade @noctcore/harness');
  });
});

describe('runCli check — verdicts', () => {
  const passing = manifest([{ name: 'lint', kind: 'lint-plugin', command: 'npx eslint .' }]);

  test('every check passing exits 0 and echoes the command (legibility)', () => {
    const h = harness({
      read: atDefaultManifest(passing),
      spawn: () => ({ status: 0, signal: null, stdout: '', stderr: '' }),
    });
    expect(runCli(['check'], h.io)).toBe(0);
    const stdout = h.out.join('\n');
    expect(stdout).toContain('→ lint: npx eslint .');
    expect(stdout).toContain('Structure lock passed');
  });

  test('a failing check exits 1 and prints the fix instruction', () => {
    const h = harness({
      read: atDefaultManifest(passing),
      spawn: () => ({ status: 1, signal: null, stdout: 'nope', stderr: '' }),
    });
    expect(runCli(['check'], h.io)).toBe(1);
    expect(h.err.join('\n')).toContain('did not pass');
    expect(h.err.join('\n')).toContain('Command: npx eslint .');
  });

  test('--json emits the StructureLockResult shape and the verdict matches the human path', () => {
    const read = atDefaultManifest(
      manifest([
        { name: 'a', kind: 'lint-plugin', command: 'run a' },
        { name: 'b', kind: 'lint-plugin', command: 'run b' },
      ]),
    );
    // First check fails, second passes → overall fail; the JSON reflects both
    // (full-run: the second still ran after the first failed).
    const failFirst = (_program: string, args: string[]): SpawnResult =>
      args[0] === 'a'
        ? { status: 2, signal: null, stdout: 'x', stderr: '' }
        : { status: 0, signal: null, stdout: '', stderr: '' };

    const jsonRun = harness({ read, spawn: failFirst });
    const code = runCli(['check', '--json'], jsonRun.io);
    expect(code).toBe(1);
    const payload = JSON.parse(jsonRun.out[0] ?? '') as {
      passed: boolean;
      checks: Array<{
        name: string;
        kind: string;
        command: string;
        status: string;
        exitCode?: number;
      }>;
      failedCheck?: string;
    };
    expect(payload.passed).toBe(false);
    expect(payload.failedCheck).toBe('a');
    expect(payload.checks).toHaveLength(2);
    expect(payload.checks[0]).toMatchObject({
      name: 'a',
      kind: 'lint-plugin',
      status: 'failed',
      exitCode: 2,
    });
    expect(payload.checks[1]).toMatchObject({ name: 'b', status: 'passed' });

    // The human path reaches the same verdict.
    const humanRun = harness({ read, spawn: failFirst });
    expect(runCli(['check'], humanRun.io)).toBe(1);
    // In --json mode the legibility echo goes to stderr (stdout stays pure JSON).
    expect(jsonRun.err.join('\n')).toContain('→ a: run a');
    expect(jsonRun.out).toHaveLength(1);
  });
});

// These exercise the REAL node-backed IO (nodeIO) in-process so the fs/spawn
// closures are covered and the runner is proven against actual subprocesses.
describe('runCli check — real nodeIO over a fixture directory', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'nc-harness-cli-'));
    mkdirSync(path.join(dir, '.noctcore'), { recursive: true });
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeManifest(checks: unknown[]): void {
    writeFileSync(path.join(dir, '.noctcore', 'harness.json'), manifest(checks), 'utf8');
  }

  /** nodeIO but with captured stdout/stderr (still real fs + real spawn). */
  function quietNodeIO(): { io: CliIO; out: string[]; err: string[] } {
    const out: string[] = [];
    const err: string[] = [];
    return {
      io: { ...nodeIO(), stdout: (l) => out.push(l), stderr: (l) => err.push(l) },
      out,
      err,
    };
  }

  test('a passing check (node -e process.exit(0)) exits 0', () => {
    writeManifest([{ name: 'ok', kind: 'lint-plugin', command: 'node -e process.exit(0)' }]);
    const q = quietNodeIO();
    expect(runCli(['check', '--dir', dir], q.io)).toBe(0);
  });

  test('a failing check (node -e process.exit(1)) exits 1', () => {
    writeManifest([{ name: 'bad', kind: 'lint-plugin', command: 'node -e process.exit(1)' }]);
    const q = quietNodeIO();
    expect(runCli(['check', '--dir', dir], q.io)).toBe(1);
  });
});

// A couple of runs through the un-wrapped nodeIO so its stdout/stderr writers
// are exercised too (writes a short line to the real streams).
describe('nodeIO Windows command launching', () => {
  test('uses cmd.exe for .cmd shims when win32 is stubbed', () => {
    const script = String.raw`
      import cp from 'node:child_process';
      import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
      import os from 'node:os';
      import path from 'node:path';

      Object.defineProperty(process, 'platform', { value: 'win32' });
      process.env.comspec = 'cmd.exe';

      const calls = [];
      cp.spawnSync = (command, args, options) => {
        calls.push({ command, args, options });
        return {
          pid: 123,
          output: [],
          stdout: '',
          stderr: '',
          status: 0,
          signal: null,
        };
      };

      const { spawnSync } = await import('cross-spawn');
      const dir = mkdtempSync(path.join(os.tmpdir(), 'cross-spawn-win32-'));

      try {
        const shim = path.join(dir, 'npm.cmd');
        writeFileSync(shim, '');
        const result = spawnSync(shim, ['--version'], { cwd: dir });

        process.stdout.write(JSON.stringify({
          status: result.status,
          command: calls[0]?.command,
          args: calls[0]?.args,
          windowsVerbatimArguments: calls[0]?.options.windowsVerbatimArguments,
        }));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    `;

    const child = nodeSpawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: path.resolve(import.meta.dir, '..'),
      encoding: 'utf8',
      timeout: 10_000,
    });

    expect(child.status).toBe(0);
    const result = JSON.parse(child.stdout);
    expect(result.status).toBe(0);
    expect(result.command).toBe('cmd.exe');
    expect(result.args).toContain('/c');
    expect(result.windowsVerbatimArguments).toBe(true);
  });

  test('passes package-manager commands to cross-spawn without a shell', () => {
    const calls: {
      program: string;
      args: string[];
      options: { cwd?: string; shell?: boolean };
    }[] = [];
    const fakeSpawn = ((
      program: string,
      args: readonly string[],
      options: { cwd?: string; shell?: boolean },
    ) => {
      calls.push({ program, args: [...args], options });
      return {
        pid: 123,
        output: [],
        stdout: '',
        stderr: '',
        status: 0,
        signal: null,
      };
    }) as unknown as typeof spawnSync;

    const io = nodeIO({ spawnSync: fakeSpawn });
    const result = io.spawn('pnpm', ['run', 'build'], {
      cwd: '/repo',
      timeoutMs: 1000,
    });

    expect(result.status).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.program).toBe('pnpm');
    expect(calls[0]?.args).toEqual(['run', 'build']);
    expect(calls[0]?.options.cwd).toBe('/repo');
    expect(calls[0]?.options.shell).toBeUndefined();
  });

  if (process.platform === 'win32') {
    test('launches the Windows npm.cmd shim', () => {
      const result = nodeIO().spawn('npm', ['--version'], {
        cwd: process.cwd(),
        timeoutMs: 10_000,
      });

      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toMatch(/^\d+\.\d+/u);
    });
  }
});

describe('nodeIO writers', () => {
  test('--version through the real nodeIO', () => {
    expect(runCli(['--version'], nodeIO())).toBe(0);
  });
  test('an unknown command through the real nodeIO exits 2', () => {
    expect(runCli(['definitely-not-a-command'], nodeIO())).toBe(2);
  });
});

describe('runCli: precompress', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'precompress-cli-'));
    mkdirSync(path.join(dir, 'dist', 'assets'), { recursive: true });
    const body = 'export const value = "a row of the module";\n'.repeat(200);
    writeFileSync(path.join(dir, 'dist', 'assets', 'a.js'), body);
    writeFileSync(path.join(dir, 'dist', 'config.js'), body);
    writeFileSync(path.join(dir, 'dist', 'logo.png'), 'not text');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const exists = (rel: string): boolean => existsSync(path.join(dir, 'dist', rel));
  const run = (argv: string[]): { code: number; out: string[]; err: string[] } => {
    const h = harness({ cwd: dir });
    return { code: runCli(argv, h.io) as number, out: h.out, err: h.err };
  };

  test('writes the .br copies precompressDir writes, and reports them', () => {
    const r = run(['precompress', 'dist']);
    expect(r.code).toBe(0);
    expect(exists('assets/a.js.br')).toBe(true);
    expect(exists('config.js.br')).toBe(true);
    expect(exists('logo.png.br')).toBe(false);
    expect(r.out.join('\n')).toMatch(/wrote 2 \.br files/u);
  });

  test('--never keeps the listed paths out, repeated and with the = form', () => {
    const r = run(['precompress', 'dist', '--never', 'config.js']);
    expect(r.code).toBe(0);
    expect(exists('config.js.br')).toBe(false);
    expect(exists('assets/a.js.br')).toBe(true);
    expect(run(['precompress', 'dist', '--never=config.js', '--never', 'assets/a.js']).code).toBe(
      1,
    );
  });

  test('exits 1 when nothing is eligible', () => {
    const r = run(['precompress', 'dist', '--min-length', '999999']);
    expect(r.code).toBe(1);
    expect(r.err.join('\n')).toMatch(/nothing to compress/u);
  });

  test('--check writes nothing and reports a missing copy', () => {
    const r = run(['precompress', 'dist', '--check']);
    expect(r.code).toBe(1);
    expect(exists('assets/a.js.br')).toBe(false);
    expect(r.err.join('\n')).toMatch(/a\.js\.br is missing/u);
  });

  test('--check reports a stale copy and passes on a fresh one', () => {
    expect(run(['precompress', 'dist']).code).toBe(0);
    expect(run(['precompress', 'dist', '--check']).code).toBe(0);
    writeFileSync(path.join(dir, 'dist', 'assets', 'a.js'), 'export const changed = 1;'.repeat(50));
    const stale = run(['precompress', 'dist', '--check']);
    expect(stale.code).toBe(1);
    expect(stale.err.join('\n')).toMatch(/does not decode/u);
  });

  test('--check honours --never: a copy for a never file is stale', () => {
    expect(run(['precompress', 'dist']).code).toBe(0);
    const r = run(['precompress', 'dist', '--check', '--never', 'config.js']);
    expect(r.code).toBe(1);
    expect(r.err.join('\n')).toMatch(/config\.js\.br stands for a file/u);
  });

  test('a usage error exits 2: no directory, two directories, a bad --min-length, a missing value', () => {
    expect(run(['precompress']).code).toBe(2);
    expect(run(['precompress', 'dist', 'other']).code).toBe(2);
    expect(run(['precompress', 'dist', '--min-length', 'abc']).code).toBe(2);
    expect(run(['precompress', 'dist', '--min-length']).code).toBe(2);
    expect(run(['precompress', 'dist', '--never']).code).toBe(2);
  });

  test('a value that is another flag is a usage error, not a path', () => {
    expect(run(['precompress', 'dist', '--never', '--check']).code).toBe(2);
    expect(run(['precompress', 'dist', '--min-length', '--never', 'x']).code).toBe(2);
    expect(exists('assets/a.js.br')).toBe(false);
  });

  test('a path that is not a directory exits 1', () => {
    const r = run(['precompress', 'missing']);
    expect(r.code).toBe(1);
    expect(r.err.join('\n')).toMatch(/is not a directory/u);
    expect(run(['precompress', path.join('dist', 'config.js')]).code).toBe(1);
  });

  test('--help lists the command', () => {
    const r = run(['--help']);
    expect(r.out.join('\n')).toMatch(/harness precompress <dir>/u);
  });
});

describe('runCli ci: the network-capable entry loads only for `ci`', () => {
  test('hands every argument but the ci token to the entry, with this CLI as its output', async () => {
    const h = harness();
    const seen: { argv: readonly string[]; cwd: string }[] = [];
    h.io.loadCiEntry = () =>
      Promise.resolve({
        runCiCli: (argv, overrides) => {
          seen.push({ argv, cwd: overrides.cwd });
          overrides.stdout('from the ci entry');
          return Promise.resolve(0);
        },
      });
    expect(await runCli(['ci', 'affected-base', '--workflow', 'ci.yml', '--help'], h.io)).toBe(0);
    expect(seen).toEqual([
      { argv: ['affected-base', '--workflow', 'ci.yml', '--help'], cwd: h.io.cwd },
    ]);
    // `--help` belongs to the ci entry here, so the runner's own usage is not printed.
    expect(h.out).toEqual(['from the ci entry']);
  });

  test('check, lint-meta, catalog and --help never load the ci entry', async () => {
    const h = harness();
    let loads = 0;
    h.io.loadCiEntry = () => {
      loads += 1;
      return Promise.reject(new Error('must not load'));
    };
    await runCli(['check'], h.io);
    await runCli(['lint-meta'], h.io);
    await runCli(['catalog'], h.io);
    await runCli(['--help'], h.io);
    expect(loads).toBe(0);
  });

  test('the real loader imports the ci entry and its usage errors exit 2', async () => {
    const h = harness();
    expect(await runCli(['ci'], h.io)).toBe(2);
    expect(h.err.join('\n')).toContain('harness ci: name a ci command: affected-base');
    const help = harness();
    expect(await runCli(['ci', '--help'], help.io)).toBe(0);
    expect(help.out.join('\n')).toContain('harness ci affected-base --workflow <file>');
  });
});

describe('runCli release-notes: its network-capable entry loads only for `release-notes`', () => {
  test('hands every argument but the release-notes token to the entry', async () => {
    const h = harness();
    const seen: (readonly string[])[] = [];
    h.io.loadReleaseNotesEntry = () =>
      Promise.resolve({
        runReleaseNotesCli: (argv, overrides) => {
          seen.push(argv);
          overrides.stdout('from the release-notes entry');
          return Promise.resolve(0);
        },
      });
    expect(await runCli(['release-notes', 'render', '--help'], h.io)).toBe(0);
    expect(seen).toEqual([['render', '--help']]);
    expect(h.out).toEqual(['from the release-notes entry']);
  });

  test('check, lint-meta, catalog, ci and --help never load the release-notes entry', async () => {
    const h = harness();
    let loads = 0;
    h.io.loadReleaseNotesEntry = () => {
      loads += 1;
      return Promise.reject(new Error('must not load'));
    };
    h.io.loadCiEntry = () => Promise.resolve({ runCiCli: () => Promise.resolve(0) });
    await runCli(['check'], h.io);
    await runCli(['lint-meta'], h.io);
    await runCli(['catalog'], h.io);
    await runCli(['ci'], h.io);
    await runCli(['--help'], h.io);
    expect(loads).toBe(0);
  });

  test('the real loader imports the entry, and a missing command exits 2', async () => {
    const h = harness();
    expect(await runCli(['release-notes'], h.io)).toBe(2);
    expect(h.err.join('\n')).toContain('release-notes: unknown command ""');
    expect(h.out.join('\n')).not.toContain('portable Structure-Lock runner');
  });

  test('--help lists the command', () => {
    const h = harness();
    runCli(['--help'], h.io);
    expect(h.out.join('\n')).toContain('harness release-notes <command>');
  });
});
