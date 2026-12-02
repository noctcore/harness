import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, it } from 'bun:test';

import {
  COULD_NOT_START,
  finishVerdict,
  installedFrom,
  type IStrykerChild,
  nodeMutationDeps,
  spawnStryker,
  strykerBin,
} from './node.js';
import type { ITreeHost } from './tree.js';

/*
 * The real I/O, against a temp directory with a fake `@stryker-mutator/core`:
 * its bin is a small script, so no test starts a real Stryker.
 */

const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'harness-mutation-')));
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

let counter = 0;
function tempDir(): string {
  counter += 1;
  const dir = join(scratch, String(counter));
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** A package whose node_modules holds a fake Stryker core whose bin runs `script`. */
function packageWithStryker(script: string): string {
  const dir = tempDir();
  writeFileSync(join(dir, 'package.json'), '{ "name": "fixture", "private": true }\n');
  const core = join(dir, 'node_modules', '@stryker-mutator', 'core');
  mkdirSync(join(core, 'bin'), { recursive: true });
  writeFileSync(
    join(core, 'package.json'),
    '{ "name": "@stryker-mutator/core", "version": "10.0.0" }\n',
  );
  writeFileSync(join(core, 'bin', 'stryker.js'), script);
  return dir;
}

const ECHO_ARGS = [
  "process.stdout.write('args ' + process.argv.slice(2).join(' ') + '\\n');",
  "process.stderr.write('cwd ' + process.cwd() + '\\n');",
  'process.exitCode = 3;',
  '',
].join('\n');

describe('finishVerdict', () => {
  it('prints the details indented, then the verdict line, with the exit code of the status', () => {
    assert.deepEqual(
      finishVerdict('mutation-lib', {
        status: 'failed',
        reason: 'two\n  lines',
        details: ['src/a.ts:2 survived', 'src/b.ts:4 survived'],
      }),
      {
        lines: [
          '  - src/a.ts:2 survived',
          '  - src/b.ts:4 survived',
          'mutation-lib: failed (two lines)',
        ],
        exitCode: 1,
      },
    );
    assert.deepEqual(finishVerdict('m', { status: 'passed', reason: 'ok' }), {
      lines: ['m: passed (ok)'],
      exitCode: 0,
    });
    assert.equal(finishVerdict('m', { status: 'blocked', reason: 'x' }).exitCode, 2);
  });
});

describe('installedFrom and strykerBin', () => {
  it('resolve from the package directory, the way Stryker loads its plugins', () => {
    const dir = packageWithStryker(ECHO_ARGS);
    assert.equal(installedFrom(dir)('@stryker-mutator/core'), true);
    assert.equal(installedFrom(dir)('@stryker-mutator/no-such-runner'), false);
    assert.equal(
      strykerBin(dir),
      join(dir, 'node_modules', '@stryker-mutator', 'core', 'bin', 'stryker.js'),
    );
  });

  it('find nothing in a package without Stryker', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'package.json'), '{}\n');
    assert.equal(strykerBin(dir), null);
  });
});

describe('spawnStryker', () => {
  it('captures what the bin printed and hands back its exit code', async () => {
    const dir = packageWithStryker(ECHO_ARGS);
    const bin = strykerBin(dir);
    assert.ok(bin !== null);
    const result = await spawnStryker(bin, ['run', 'stryker.config.mjs'], dir, true);
    assert.equal(result.exitCode, 3);
    assert.match(result.output ?? '', /^args run stryker\.config\.mjs$/mu);
    assert.match(result.output ?? '', /^cwd /mu);
  });

  it('streams instead of capturing when asked to', async () => {
    const dir = packageWithStryker('process.exitCode = 0;\n');
    const bin = strykerBin(dir);
    assert.ok(bin !== null);
    assert.deepEqual(await spawnStryker(bin, ['run'], dir, false), { exitCode: 0, output: null });
  });

  it('reads a child that a signal ended as 128 plus the signal', async () => {
    if (process.platform === 'win32') return; // Windows has no POSIX signals to end a child with.
    const dir = packageWithStryker(
      "process.kill(process.pid, 'SIGTERM');\nsetTimeout(() => {}, 5000);\n",
    );
    const bin = strykerBin(dir);
    assert.ok(bin !== null);
    assert.equal((await spawnStryker(bin, [], dir, true)).exitCode, 143);
  });

  it('reads a cwd that does not exist as could not start', async () => {
    const result = await spawnStryker('bin.js', [], join(scratch, 'no', 'such', 'dir'), true);
    assert.equal(result.exitCode, COULD_NOT_START);
  });
});

describe('nodeMutationDeps', () => {
  it('reads, writes (creating directories) and removes files', () => {
    const dir = tempDir();
    const deps = nodeMutationDeps(dir, { log: () => {} });
    const file = join(dir, 'a', 'b', 'c.json');
    assert.equal(deps.root, dir);
    assert.equal(deps.readFile(file), null);
    deps.writeFile(file, '{}\n');
    assert.equal(deps.readFile(file), '{}\n');
    deps.removeFile(file);
    assert.equal(deps.readFile(file), null);
    deps.removeFile(file); // not there: not an error
    assert.equal(typeof deps.now(), 'number');
    assert.equal(deps.installed(dir)('@stryker-mutator/core'), false);
  });

  it('loads a config module through a dynamic import', async () => {
    const dir = tempDir();
    const config = join(dir, 'stryker.config.mjs');
    writeFileSync(config, "export default { testRunner: 'command' };\n");
    const module = (await nodeMutationDeps(dir).loadConfig(config)) as {
      default: { testRunner: string };
    };
    assert.equal(module.default.testRunner, 'command');
  });

  it('runs git at the root, with its status and output', () => {
    const deps = nodeMutationDeps(tempDir());
    const version = deps.git(['--version']);
    assert.equal(version.status, 0);
    assert.match(version.stdout ?? '', /^git version /u);
    assert.notEqual(deps.git(['no-such-subcommand-here']).status, 0);
  });

  it('runs the Stryker the package resolves, and prints captured output once it ended', async () => {
    const dir = packageWithStryker(ECHO_ARGS);
    const written: string[] = [];
    const deps = nodeMutationDeps(dir, { log: () => {}, write: (text) => written.push(text) });
    const result = await deps.stryker(dir, ['run', 'x.json'], true);
    assert.equal(result.exitCode, 3);
    assert.deepEqual(written, [result.output]);
  });

  it('reads a Stryker that does not resolve, or noStryker, as could not start', async () => {
    const logged: string[] = [];
    const bare = tempDir();
    writeFileSync(join(bare, 'package.json'), '{}\n');
    const missing = await nodeMutationDeps(bare, { log: (line) => logged.push(line) }).stryker(
      bare,
      ['run'],
      false,
    );
    assert.deepEqual(missing, { exitCode: COULD_NOT_START, output: null });
    assert.match(logged[0] ?? '', /@stryker-mutator\/core does not resolve/u);

    const dir = packageWithStryker(ECHO_ARGS);
    const off = await nodeMutationDeps(dir, {
      noStryker: true,
      log: (line) => logged.push(line),
    }).stryker(dir, ['run'], true);
    assert.deepEqual(off, { exitCode: COULD_NOT_START, output: null });
    assert.equal(logged[1], 'Stryker not started: noStryker is set');
  });
});

/*
 * An interrupt, against a fake Stryker that starts a grandchild: the stop has
 * to end the whole tree, not only the process spawnStryker started. The signal
 * is delivered by emitting it on a private emitter, so no test signals itself.
 */

const POSIX = process.platform !== 'win32';

/** A Stryker bin that starts a grandchild (pid written to `argv[2]`), then waits. */
function grandchildScript(grandchildBody: string): string {
  return [
    "const { spawn } = require('node:child_process');",
    "const { writeFileSync } = require('node:fs');",
    `const grandchild = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildBody)}, process.argv[2] + '.ready'], { stdio: 'ignore' });`,
    'writeFileSync(process.argv[2], String(grandchild.pid));',
    'setInterval(() => {}, 1000);',
    '',
  ].join('\n');
}

const READY = "require('node:fs').writeFileSync(process.argv[1], 'ready');";
const WAIT_FOREVER = `${READY} setInterval(() => {}, 1000);`;
const IGNORE_SIGTERM = `process.on('SIGTERM', () => {}); process.on('SIGHUP', () => {}); ${READY} setInterval(() => {}, 1000);`;

/** Whether the fake Stryker wrote the grandchild's pid and the grandchild reported itself ready. */
function started(pidFile: string): boolean {
  return (
    existsSync(`${pidFile}.ready`) && existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== ''
  );
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function interruptedRun(
  grandchildBody: string,
  signal: 'SIGINT' | 'SIGTERM' | 'SIGHUP',
  graceMs: number,
): Promise<{
  result: Awaited<ReturnType<typeof spawnStryker>>;
  grandchild: number;
  notes: string[];
  stoppedInMs: number;
}> {
  const dir = packageWithStryker(grandchildScript(grandchildBody));
  const bin = strykerBin(dir);
  assert.ok(bin !== null);
  const pidFile = join(dir, 'grandchild.pid');
  const signals = new EventEmitter();
  const notes: string[] = [];
  const running = spawnStryker(bin, [pidFile], dir, true, {
    signals,
    graceMs,
    note: (line) => notes.push(line),
  });
  await until(() => started(pidFile), 'the grandchild to be ready');
  const grandchild = Number(readFileSync(pidFile, 'utf8'));
  assert.ok(alive(grandchild), 'the grandchild runs before the interrupt');
  const sent = Date.now();
  signals.emit(signal);
  const result = await running;
  const stoppedInMs = Date.now() - sent;
  assert.equal(signals.listenerCount(signal), 0, 'the listeners are taken off again');
  return { result, grandchild, notes, stoppedInMs };
}

describe('spawnStryker: an interrupt stops the whole tree', () => {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    it(`${signal} ends Stryker and its grandchild, and the result names the signal`, async () => {
      if (!POSIX) return; // The Windows branch is proven through the fake host in tree.test.ts.
      const { result, grandchild, notes } = await interruptedRun(WAIT_FOREVER, signal, 5_000);
      assert.equal(result.interrupted, signal);
      assert.equal(result.exitCode, signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 129);
      assert.equal(alive(grandchild), false, 'no descendant survives the interrupt');
      assert.ok(notes.some((line) => line.startsWith(`${signal}:`)));
    });
  }

  it('kills a grandchild that ignores the signal once the grace period is over', async () => {
    if (!POSIX) return;
    const { result, grandchild, stoppedInMs } = await interruptedRun(
      IGNORE_SIGTERM,
      'SIGTERM',
      300,
    );
    assert.equal(result.interrupted, 'SIGTERM');
    assert.equal(alive(grandchild), false, 'SIGKILL ended what SIGTERM could not');
    assert.ok(stoppedInMs >= 300, 'the grace period was waited out first');
  });

  it('ignores a second signal while it is still stopping', async () => {
    if (!POSIX) return;
    const dir = packageWithStryker(grandchildScript(IGNORE_SIGTERM));
    const bin = strykerBin(dir);
    assert.ok(bin !== null);
    const pidFile = join(dir, 'grandchild.pid');
    const signals = new EventEmitter();
    const notes: string[] = [];
    const running = spawnStryker(bin, [pidFile], dir, false, {
      signals,
      graceMs: 300,
      note: (line) => notes.push(line),
    });
    await until(() => started(pidFile), 'the grandchild to be ready');
    signals.emit('SIGTERM');
    signals.emit('SIGINT');
    const result = await running;
    assert.equal(result.interrupted, 'SIGTERM');
    assert.ok(
      notes.some((line) => line === 'SIGINT ignored, still stopping Stryker after SIGTERM'),
    );
    assert.equal(alive(Number(readFileSync(pidFile, 'utf8'))), false);
  });

  it('puts the child in a process group of its own, so a terminal Ctrl-C reaches only this process', async () => {
    if (!POSIX) return;
    const dir = packageWithStryker(
      "process.stdout.write(String(process.pid) + ' ' + require('node:child_process').execFileSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }).trim());\n",
    );
    const bin = strykerBin(dir);
    assert.ok(bin !== null);
    const [pid, pgid] = (await spawnStryker(bin, [], dir, true)).output?.split(' ') ?? [];
    assert.equal(pgid, pid);
  });

  it('stops workers a Stryker that ended on its own left behind', async () => {
    if (!POSIX) return;
    const dir = packageWithStryker(
      [
        "const { spawn } = require('node:child_process');",
        "const { writeFileSync } = require('node:fs');",
        `const grandchild = spawn(process.execPath, ['-e', ${JSON.stringify(WAIT_FOREVER)}, process.argv[2] + '.ready'], { stdio: 'ignore' });`,
        'grandchild.unref();',
        'writeFileSync(process.argv[2], String(grandchild.pid));',
        '',
      ].join('\n'),
    );
    const bin = strykerBin(dir);
    assert.ok(bin !== null);
    const pidFile = join(dir, 'grandchild.pid');
    const result = await spawnStryker(bin, [pidFile], dir, false);
    assert.deepEqual(result, { exitCode: 0, output: null });
    const grandchild = Number(readFileSync(pidFile, 'utf8'));
    await until(() => !alive(grandchild), 'the leftover worker to be stopped');
  });
});

/** A child whose lifecycle the test drives, for the platform branches that cannot run here. */
class FakeChild extends EventEmitter implements IStrykerChild {
  public readonly stdout = null;
  public readonly stderr = null;
  public exitCode: number | null = null;
  public signalCode: NodeJS.Signals | null = null;
  public constructor(public readonly pid: number | undefined) {
    super();
  }
}

describe('spawnStryker: the Windows path through the injected seams (unrun on a real Windows)', () => {
  it('spawns without detaching and ends the tree with taskkill /t /f after the grace period', async () => {
    const child = new FakeChild(4242);
    const spawned: { detached?: boolean | undefined; windowsHide?: boolean | undefined }[] = [];
    const taskkills: string[] = [];
    const host: ITreeHost = {
      platform: 'win32',
      signalGroup: () => {
        throw new Error('a POSIX signal on Windows');
      },
      groupAlive: () => false,
      taskkill: (args) => {
        taskkills.push(args.join(' '));
        child.emit('exit');
        child.emit('close', 1, null);
      },
      now: () => 0,
      sleep: () => Promise.resolve(),
    };
    const signals = new EventEmitter();
    const running = spawnStryker('bin.js', ['run'], '/work', false, {
      host,
      signals,
      graceMs: 10,
      note: () => {},
      spawn: (_command, _args, options) => {
        spawned.push({ detached: options.detached, windowsHide: options.windowsHide });
        return child;
      },
    });
    signals.emit('SIGHUP');
    const result = await running;
    assert.deepEqual(spawned, [{ detached: false, windowsHide: true }]);
    assert.deepEqual(taskkills, ['/pid 4242 /t /f']);
    assert.deepEqual(result, { exitCode: 129, output: null, interrupted: 'SIGHUP' });
  });

  it('still ends an interrupted run, and says so, when stopping the tree fails', async () => {
    const child = new FakeChild(77);
    const notes: string[] = [];
    const host: ITreeHost = {
      platform: 'linux',
      signalGroup: () => {
        throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' });
      },
      groupAlive: () => true,
      taskkill: () => {},
      now: () => 0,
      sleep: () => Promise.resolve(),
    };
    const signals = new EventEmitter();
    const running = spawnStryker('bin.js', [], '/work', false, {
      host,
      signals,
      note: (line) => notes.push(line),
      spawn: () => child,
    });
    signals.emit('SIGINT');
    assert.deepEqual(await running, { exitCode: 130, output: null, interrupted: 'SIGINT' });
    assert.ok(notes.includes("could not stop Stryker's tree: EINVAL"));
  });

  it('reads a child that could not be spawned as could not start', async () => {
    const child = new FakeChild(undefined);
    const running = spawnStryker('bin.js', [], '/work', false, {
      signals: new EventEmitter(),
      spawn: () => child,
    });
    child.emit('error', new Error('ENOENT'));
    assert.equal((await running).exitCode, COULD_NOT_START);
  });
});

describe('finishVerdict: an interrupt', () => {
  const interrupted = {
    status: 'blocked',
    reason: 'interrupted by SIGINT',
    interrupted: 'SIGINT',
  } as const;

  it('prints the blocked line and exits 2 by default', () => {
    assert.deepEqual(finishVerdict('mutation-lib', interrupted), {
      lines: ['mutation-lib: blocked (interrupted by SIGINT)'],
      exitCode: 2,
    });
  });

  it('exits 128 plus the signal number when asked to', () => {
    const exit = (signal: 'SIGINT' | 'SIGTERM' | 'SIGHUP'): number =>
      finishVerdict(
        'm',
        { ...interrupted, interrupted: signal, reason: `interrupted by ${signal}` },
        { exitOnInterrupt: true },
      ).exitCode;
    assert.deepEqual([exit('SIGINT'), exit('SIGTERM'), exit('SIGHUP')], [130, 143, 129]);
  });

  it('leaves every other verdict on 0, 1 and 2, whatever the option says', () => {
    const options = { exitOnInterrupt: true };
    assert.equal(finishVerdict('m', { status: 'passed', reason: 'ok' }, options).exitCode, 0);
    assert.equal(finishVerdict('m', { status: 'failed', reason: 'no' }, options).exitCode, 1);
    assert.equal(finishVerdict('m', { status: 'blocked', reason: 'x' }, options).exitCode, 2);
  });
});
