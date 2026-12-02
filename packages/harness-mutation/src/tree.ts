import { constants } from 'node:os';

/*
 * Stopping a child AND everything it started. Killing a direct child orphans
 * its workers on every platform, and an orphaned worker keeps running (and
 * keeps its ports and files). POSIX: the child is spawned `detached`, so it
 * leads a process group of its own, and the whole group is signalled and then
 * waited for. Windows has no process groups to signal, so after a grace period
 * `taskkill /pid <pid> /t /f` ends the tree from the child's pid.
 *
 * Everything that touches the operating system goes through ITreeHost, so the
 * Windows branch is proven here with a fake host on any platform.
 */

/** The signals a run is interrupted by: Ctrl-C, a termination request, a closed terminal. */
export const INTERRUPT_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

export type InterruptSignal = (typeof INTERRUPT_SIGNALS)[number];

/** How long a tree gets to end on its signal before it is killed outright. */
export const STOP_GRACE_MS = 5_000;

/** How long a stop waits for what it just killed to be gone. */
const KILL_WAIT_MS = 1_000;

const POLL_MS = 50;

/** The exit code a shell gives a process a signal ended: 128 plus the signal's number. */
export function signalExitCode(signal: NodeJS.Signals): number {
  return 128 + (constants.signals[signal] ?? 0);
}

/** Spawn options that let `stopTree` reach every process the child starts. */
export function treeSpawnOptions(platform: NodeJS.Platform): {
  readonly detached: boolean;
  readonly windowsHide: true;
} {
  return { detached: platform !== 'win32', windowsHide: true };
}

export type KillTreePlan =
  | { readonly kind: 'group'; readonly pgid: number }
  | { readonly kind: 'taskkill'; readonly args: readonly string[] };

/**
 * A pid a tree can be led by. 0 and 1 would signal the caller's own group or
 * every process, and a negative or fractional number is no pid at all.
 */
function assertTreePid(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 1) {
    throw new RangeError(`${String(pid)} is not a pid a process tree can be stopped by`);
  }
}

/** How a tree led by `pid` is ended on `platform`. */
export function killTreePlan(pid: number, platform: NodeJS.Platform): KillTreePlan {
  assertTreePid(pid);
  return platform === 'win32'
    ? { kind: 'taskkill', args: ['/pid', String(pid), '/t', '/f'] }
    : { kind: 'group', pgid: pid };
}

export interface ITreeHost {
  readonly platform: NodeJS.Platform;
  /** Signal every member of process group `pgid`; throws the OS error (ESRCH, EPERM) as `process.kill` does. */
  readonly signalGroup: (pgid: number, signal: NodeJS.Signals) => void;
  /** Whether process group `pgid` still has a member. */
  readonly groupAlive: (pgid: number) => boolean;
  /** Run `taskkill` with `args` and wait for it. */
  readonly taskkill: (args: readonly string[]) => void;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

/** The real host. Its timers never keep the process alive on their own. */
export const nodeTreeHost = (taskkill: (args: readonly string[]) => void): ITreeHost => ({
  platform: process.platform,
  signalGroup: (pgid, signal) => {
    process.kill(-pgid, signal);
  },
  groupAlive: (pgid) => {
    try {
      process.kill(-pgid, 0);
      return true;
    } catch (error) {
      // EPERM: a member this user may not signal, which is still a member.
      return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  },
  taskkill,
  now: () => Date.now(),
  sleep: (ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms).unref();
    }),
});

/** The child whose tree is stopped. */
export interface ITreeLeader {
  readonly pid: number;
  /** Whether the direct child has already exited. */
  readonly hasExited: () => boolean;
  /** Resolves once the direct child has exited. */
  readonly exited: Promise<void>;
}

/** Signal a group; ESRCH (gone) and EPERM (not ours to signal) are not errors here, the wait sees them. */
function signalGroup(host: ITreeHost, pgid: number, signal: NodeJS.Signals): void {
  try {
    host.signalGroup(pgid, signal);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== 'ESRCH' && code !== 'EPERM') throw error;
  }
}

async function groupGone(host: ITreeHost, pgid: number, deadline: number): Promise<boolean> {
  while (host.groupAlive(pgid)) {
    if (host.now() >= deadline) return false;
    await host.sleep(POLL_MS);
  }
  return true;
}

async function stopGroup(
  leader: ITreeLeader,
  signal: NodeJS.Signals,
  graceMs: number,
  host: ITreeHost,
): Promise<boolean> {
  const { pid } = leader;
  assertTreePid(pid);
  if (leader.hasExited() && !host.groupAlive(pid)) return true;
  signalGroup(host, pid, signal);
  if (await groupGone(host, pid, host.now() + graceMs)) return true;
  signalGroup(host, pid, 'SIGKILL');
  return groupGone(host, pid, host.now() + KILL_WAIT_MS);
}

/** Resolves true when `leader` exits within `ms`, false when the time is up first. */
async function exitsWithin(leader: ITreeLeader, ms: number, host: ITreeHost): Promise<boolean> {
  return Promise.race([leader.exited.then(() => true), host.sleep(ms).then(() => false)]);
}

async function stopWindowsTree(
  leader: ITreeLeader,
  graceMs: number,
  host: ITreeHost,
): Promise<boolean> {
  if (leader.hasExited()) return true;
  // A console Ctrl-C reaches the whole console, so the child may end by itself
  // within the grace period; a termination request or a closed terminal does not.
  if (await exitsWithin(leader, graceMs, host)) return true;
  const plan = killTreePlan(leader.pid, host.platform);
  if (plan.kind === 'taskkill') host.taskkill(plan.args);
  return exitsWithin(leader, KILL_WAIT_MS, host);
}

/**
 * Stop `leader` and every process it started, waiting until they are gone.
 * `signal` goes to the whole process group first (POSIX); whatever is still
 * there after `graceMs` is killed. Resolves true when the tree is gone, false
 * when something survived the kill (a process this user may not signal).
 */
export function stopTree(
  leader: ITreeLeader,
  signal: NodeJS.Signals,
  host: ITreeHost,
  graceMs: number = STOP_GRACE_MS,
): Promise<boolean> {
  return host.platform === 'win32'
    ? stopWindowsTree(leader, graceMs, host)
    : stopGroup(leader, signal, graceMs, host);
}
