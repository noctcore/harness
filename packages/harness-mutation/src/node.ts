import { spawn, type SpawnOptions, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { IMutationDeps, IStrykerExit } from './run.js';
import {
  INTERRUPT_SIGNALS,
  type InterruptSignal,
  type ITreeHost,
  nodeTreeHost,
  signalExitCode,
  STOP_GRACE_MS,
  stopTree,
  treeSpawnOptions,
} from './tree.js';
import { exitCodeFor, type IMutationVerdict, verdictLine } from './verdict.js';

/*
 * The real I/O behind runMutation: files, a dynamic import of the Stryker
 * config, git at the repo root, and Stryker itself, resolved from the target
 * package the way Stryker resolves its own plugins. Stryker is a peer
 * dependency: nothing here imports it, the run spawns its bin with the Node
 * that runs this.
 */

/** The exit code verdict.ts reads as "Stryker could not be started". */
export const COULD_NOT_START = 127;

/** Room for the zero-context diff of a large change; past it git's status is non-zero and the run is blocked. */
const GIT_OUTPUT_LIMIT = 256 * 1024 * 1024;

export interface INodeMutationOptions {
  /**
   * Stop where Stryker would start: the run then reads as one that could not
   * start, which is blocked. A test of a consumer's CLI passes it so a broken
   * refusal can never begin a run of many minutes; it can turn a verdict into
   * "proved nothing" and never into a pass.
   */
  readonly noStryker?: boolean;
  /** Where log lines go. Defaults to `console.log`. */
  readonly log?: (line: string) => void;
  /** Where captured Stryker output is written once the run ended. Defaults to stdout. */
  readonly write?: (text: string) => void;
}

/** Whether `name` resolves from `packageDir`, the way Stryker loads its plugins from its cwd. */
export function installedFrom(packageDir: string): (name: string) => boolean {
  const require = createRequire(join(packageDir, 'package.json'));
  return (name) => {
    try {
      require.resolve(`${name}/package.json`);
      return true;
    } catch {
      return false;
    }
  };
}

/** The Stryker bin `@stryker-mutator/core` installs for `packageDir`, or null when it does not resolve. */
export function strykerBin(packageDir: string): string | null {
  try {
    const manifest = createRequire(join(packageDir, 'package.json')).resolve(
      '@stryker-mutator/core/package.json',
    );
    return join(dirname(manifest), 'bin', 'stryker.js');
  } catch {
    return null;
  }
}

/** The child process as spawnStryker uses it; a real ChildProcess is one. */
export interface IStrykerChild {
  readonly pid: number | undefined;
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(
    event: 'close',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  once(event: 'exit', listener: () => void): unknown;
}

/** The process whose signals interrupt a run. */
export interface ISignalSource {
  on(signal: InterruptSignal, listener: () => void): unknown;
  off(signal: InterruptSignal, listener: () => void): unknown;
}

/** What spawnStryker touches besides the child itself; every field is for a test to replace. */
export interface ISpawnStrykerOptions {
  /** Starts the child. Defaults to `child_process.spawn`. */
  readonly spawn?: (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => IStrykerChild;
  /** The operating system seam of the tree stop. Defaults to the real one. */
  readonly host?: ITreeHost;
  /** Where signals come from. Defaults to `process`. */
  readonly signals?: ISignalSource;
  /** How long a tree gets to end on its signal before it is killed. Defaults to {@link STOP_GRACE_MS}. */
  readonly graceMs?: number;
  /** Where notes about an interrupt go. Defaults to `console.error`. */
  readonly note?: (line: string) => void;
}

function runTaskkill(args: readonly string[]): void {
  spawnSync('taskkill', [...args], { stdio: 'ignore', windowsHide: true });
}

/**
 * Run the Stryker bin under the current Node with `cwd`, streaming or
 * capturing its output. The child leads a process group of its own on POSIX,
 * so a terminal's Ctrl-C reaches this process alone and this decides what
 * happens to Stryker. SIGINT, SIGTERM and SIGHUP sent to this process stop the
 * whole tree Stryker started (the group, then SIGKILL after a grace period;
 * `taskkill /T /F` on Windows) and the result names the signal in
 * `interrupted`: the run reads as interrupted (blocked), never as a result.
 * A child that ended on its own has its leftover group members stopped too.
 */
export function spawnStryker(
  bin: string,
  args: readonly string[],
  cwd: string,
  capture: boolean,
  options: ISpawnStrykerOptions = {},
): Promise<IStrykerExit> {
  const host = options.host ?? nodeTreeHost(runTaskkill);
  const signals: ISignalSource = options.signals ?? process;
  const graceMs = options.graceMs ?? STOP_GRACE_MS;
  const note = options.note ?? ((line: string) => console.error(line));
  const start =
    options.spawn ?? ((command, argv, spawnOptions) => spawn(command, [...argv], spawnOptions));
  return new Promise((resolvePromise) => {
    const child = start(process.execPath, [bin, ...args], {
      cwd,
      stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      ...treeSpawnOptions(host.platform),
    });
    const chunks: string[] = [];
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => chunks.push(chunk));
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => chunks.push(chunk));
    let exited = false;
    const exit = new Promise<void>((resolveExit) => {
      child.once('exit', () => {
        exited = true;
        resolveExit();
      });
    });
    // The stop's own timers and the signal listeners do not keep the event loop
    // alive: once the direct child has exited, nothing would, and the process
    // would end before the grace period's SIGKILL and before the run settles.
    const stop = (signal: NodeJS.Signals): Promise<boolean> => {
      const { pid } = child;
      if (pid === undefined) return Promise.resolve(true);
      const hold = setInterval(() => {}, 1_000);
      return stopTree(
        { pid, hasExited: () => exited, exited: exit },
        signal,
        host,
        graceMs,
      ).finally(() => {
        clearInterval(hold);
      });
    };
    let interrupted: InterruptSignal | null = null;
    let settled = false;
    const listeners = INTERRUPT_SIGNALS.map((signal) => {
      const listener = (): void => {
        if (interrupted !== null) {
          note(`${signal} ignored, still stopping Stryker after ${interrupted}`);
          return;
        }
        interrupted = signal;
        note(`${signal}: stopping Stryker and everything it started`);
        // A stop that fails must still end the run: it is interrupted either way.
        void stop(signal)
          .catch((error: unknown) => {
            note(
              `could not stop Stryker's tree: ${error instanceof Error ? error.message : String(error)}`,
            );
            return false;
          })
          .then((gone) => {
            if (!gone) note('something Stryker started is still running after SIGKILL');
            settle(signalExitCode(signal), signal);
          });
      };
      signals.on(signal, listener);
      return { signal, listener };
    });
    function settle(exitCode: number, signal: InterruptSignal | null): void {
      if (settled) return;
      settled = true;
      for (const { signal: name, listener } of listeners) signals.off(name, listener);
      resolvePromise({
        exitCode,
        output: capture ? chunks.join('') : null,
        ...(signal === null ? {} : { interrupted: signal }),
      });
    }
    child.on('error', () => {
      settle(COULD_NOT_START, interrupted);
    });
    child.once('exit', () => {
      // Workers a Stryker that ended on its own left behind end with it.
      if (interrupted === null && host.platform !== 'win32' && child.pid !== undefined) {
        if (host.groupAlive(child.pid)) {
          stop('SIGTERM').catch((error: unknown) => {
            note(
              `could not stop what Stryker left behind: ${error instanceof Error ? error.message : String(error)}`,
            );
          });
        }
      }
    });
    child.on('close', (code, signal) => {
      if (interrupted !== null) return; // the interrupt settles once the tree is gone
      settle(signal !== null ? signalExitCode(signal) : (code ?? COULD_NOT_START), null);
    });
  });
}

/** The real deps for the repository at `root` (absolute). */
export function nodeMutationDeps(root: string, options: INodeMutationOptions = {}): IMutationDeps {
  const log = options.log ?? ((line: string) => console.log(line));
  const write = options.write ?? ((text: string) => process.stdout.write(text));
  return {
    root,
    loadConfig: (file) => import(pathToFileURL(file).href),
    installed: installedFrom,
    readFile: (file) => (existsSync(file) ? readFileSync(file, 'utf8') : null),
    writeFile: (file, text) => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text, 'utf8');
    },
    removeFile: (file) => {
      rmSync(file, { force: true });
    },
    stryker: async (packageDir, args, capture) => {
      if (options.noStryker === true) {
        log('Stryker not started: noStryker is set');
        return { exitCode: COULD_NOT_START, output: null };
      }
      const bin = strykerBin(packageDir);
      if (bin === null) {
        log(`Stryker not started: @stryker-mutator/core does not resolve from ${packageDir}`);
        return { exitCode: COULD_NOT_START, output: null };
      }
      const result = await spawnStryker(bin, args, packageDir, capture);
      // A changed-line run is seconds: its output is shown once it has ended.
      if (result.output !== null) write(result.output);
      return result;
    },
    git: (args) => {
      const result = spawnSync('git', [...args], {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: GIT_OUTPUT_LIMIT,
        windowsHide: true,
      });
      // spawnSync gives no output at all (not an empty string) for a git it could not start.
      return {
        status: result.status ?? 1,
        stdout: typeof result.stdout === 'string' ? result.stdout : null,
      };
    },
    now: () => Date.now(),
    log,
  };
}

export interface IFinishedVerdict {
  /** The verdict's detail lines (indented), then its verdict line. */
  readonly lines: readonly string[];
  /** 0 passed, 1 failed, 2 blocked. */
  readonly exitCode: number;
}

export interface IFinishOptions {
  /**
   * Exit 128 plus the signal's number (130 for SIGINT, 143 for SIGTERM, 129
   * for SIGHUP) for a run an interrupt ended, the code a shell gives a
   * process a signal ended, instead of 2. Off by default: an interrupted run
   * is a blocked one.
   */
  readonly exitOnInterrupt?: boolean;
}

/**
 * How a run leaves the process: its last lines, then its exit code. Print the
 * lines and set `process.exitCode`; do not call `process.exit`, which can cut
 * off output still in a pipe (the verdict line included).
 */
export function finishVerdict(
  checkId: string,
  verdict: IMutationVerdict,
  options: IFinishOptions = {},
): IFinishedVerdict {
  const interrupted =
    options.exitOnInterrupt === true && verdict.interrupted !== undefined
      ? verdict.interrupted
      : null;
  return {
    lines: [
      ...(verdict.details ?? []).map((detail) => `  - ${detail}`),
      verdictLine(checkId, verdict),
    ],
    exitCode: interrupted === null ? exitCodeFor(verdict.status) : signalExitCode(interrupted),
  };
}
