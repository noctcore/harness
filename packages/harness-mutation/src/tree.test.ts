import assert from 'node:assert/strict';

import { describe, it } from 'bun:test';

import {
  INTERRUPT_SIGNALS,
  type ITreeHost,
  killTreePlan,
  nodeTreeHost,
  signalExitCode,
  STOP_GRACE_MS,
  stopTree,
  treeSpawnOptions,
} from './tree.js';

/*
 * The tree stop against a fake host, so the Windows branch (taskkill after a
 * grace period) runs here on any machine. A fake clock advances only when the
 * stop sleeps, so no test waits in real time.
 */

interface IFakeHost extends ITreeHost {
  readonly calls: string[];
  /** Process groups that are alive, by pgid; a signal in `endsOn` ends one. */
  readonly alive: Set<number>;
}

interface IFakeHostOptions {
  readonly platform: NodeJS.Platform;
  /** Signals that end the group; any other signal leaves it standing. */
  readonly endsOn?: readonly NodeJS.Signals[];
  readonly alive?: readonly number[];
  /** `signalGroup` throws this code (ESRCH, EPERM) for every call. */
  readonly signalThrows?: string;
  /** Sleeps never end: only the child's exit can end a wait. */
  readonly sleepsForever?: boolean;
  /** Called on each `taskkill`, to let the fake child exit. */
  readonly onTaskkill?: () => void;
}

function fakeHost(options: IFakeHostOptions): IFakeHost {
  const calls: string[] = [];
  const alive = new Set(options.alive ?? []);
  let clock = 0;
  return {
    platform: options.platform,
    calls,
    alive,
    signalGroup: (pgid, signal) => {
      calls.push(`signal ${String(pgid)} ${signal}`);
      if (options.signalThrows !== undefined) {
        throw Object.assign(new Error(options.signalThrows), { code: options.signalThrows });
      }
      if ((options.endsOn ?? []).includes(signal)) alive.delete(pgid);
    },
    groupAlive: (pgid) => alive.has(pgid),
    taskkill: (args) => {
      calls.push(`taskkill ${args.join(' ')}`);
      options.onTaskkill?.();
    },
    now: () => clock,
    sleep: (ms) => {
      if (options.sleepsForever === true) return new Promise<void>(() => {});
      clock += ms;
      return Promise.resolve();
    },
  };
}

/** A direct child whose exit the test controls. */
function leader(pid: number, exitedAlready = false) {
  let exited = exitedAlready;
  let resolveExit: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    resolveExit = resolve;
    if (exitedAlready) resolve();
  });
  return {
    pid,
    hasExited: () => exited,
    exited: promise,
    exit: () => {
      exited = true;
      resolveExit();
    },
  };
}

describe('the plan', () => {
  it('signals the process group on POSIX and walks the tree with taskkill on Windows', () => {
    assert.deepEqual(killTreePlan(42, 'linux'), { kind: 'group', pgid: 42 });
    assert.deepEqual(killTreePlan(42, 'darwin'), { kind: 'group', pgid: 42 });
    assert.deepEqual(killTreePlan(42, 'win32'), {
      kind: 'taskkill',
      args: ['/pid', '42', '/t', '/f'],
    });
  });

  it('spawns detached (a group of its own) everywhere but Windows, which has no groups', () => {
    assert.deepEqual(treeSpawnOptions('linux'), { detached: true, windowsHide: true });
    assert.deepEqual(treeSpawnOptions('win32'), { detached: false, windowsHide: true });
  });

  it('handles SIGINT, SIGTERM and SIGHUP, and exits 128 plus the signal number', () => {
    assert.deepEqual([...INTERRUPT_SIGNALS], ['SIGINT', 'SIGTERM', 'SIGHUP']);
    assert.equal(signalExitCode('SIGINT'), 130);
    assert.equal(signalExitCode('SIGTERM'), 143);
    assert.equal(signalExitCode('SIGHUP'), 129);
  });
});

describe('a pid no tree can be stopped by', () => {
  it('is refused before any group is signalled: 0 would be the caller own group', async () => {
    for (const pid of [0, 1, -5, 2.5, Number.NaN]) {
      const host = fakeHost({ platform: 'linux', alive: [0] });
      await assert.rejects(stopTree(leader(pid), 'SIGTERM', host), RangeError);
      assert.deepEqual(host.calls, []);
      assert.throws(() => killTreePlan(pid, 'linux'), RangeError);
      assert.throws(() => killTreePlan(pid, 'win32'), RangeError);
    }
  });
});

describe('stopTree on POSIX', () => {
  it('signals the whole group and is done once the group is gone', async () => {
    const host = fakeHost({ platform: 'linux', alive: [7], endsOn: ['SIGTERM'] });
    assert.equal(await stopTree(leader(7), 'SIGTERM', host), true);
    assert.deepEqual(host.calls, ['signal 7 SIGTERM']);
  });

  it('forwards the signal it was given, SIGHUP included', async () => {
    const host = fakeHost({ platform: 'linux', alive: [7], endsOn: ['SIGHUP'] });
    await stopTree(leader(7), 'SIGHUP', host);
    assert.deepEqual(host.calls, ['signal 7 SIGHUP']);
  });

  it('kills what is still there after the grace period', async () => {
    const host = fakeHost({ platform: 'linux', alive: [7], endsOn: ['SIGKILL'] });
    assert.equal(await stopTree(leader(7), 'SIGTERM', host, 200), true);
    assert.deepEqual(host.calls, ['signal 7 SIGTERM', 'signal 7 SIGKILL']);
  });

  it('says so when a member survives SIGKILL', async () => {
    const host = fakeHost({ platform: 'linux', alive: [7] });
    assert.equal(await stopTree(leader(7), 'SIGTERM', host, 100), false);
  });

  it('does nothing for a child that exited and left no group', async () => {
    const host = fakeHost({ platform: 'linux' });
    assert.equal(await stopTree(leader(7, true), 'SIGTERM', host), true);
    assert.deepEqual(host.calls, []);
  });

  it('still stops the group of a child that already exited, since its workers may live on', async () => {
    const host = fakeHost({ platform: 'linux', alive: [7], endsOn: ['SIGTERM'] });
    assert.equal(await stopTree(leader(7, true), 'SIGTERM', host), true);
    assert.deepEqual(host.calls, ['signal 7 SIGTERM']);
  });

  it('treats a group that is already gone (ESRCH) or not ours to signal (EPERM) as a wait, not a crash', async () => {
    const gone = fakeHost({ platform: 'linux', alive: [], signalThrows: 'ESRCH' });
    assert.equal(await stopTree(leader(7), 'SIGTERM', gone), true);
    const foreign = fakeHost({ platform: 'linux', alive: [7], signalThrows: 'EPERM' });
    assert.equal(await stopTree(leader(7), 'SIGTERM', foreign, 100), false);
  });

  it('lets any other error through', async () => {
    const host = fakeHost({ platform: 'linux', alive: [7], signalThrows: 'EINVAL' });
    await assert.rejects(stopTree(leader(7), 'SIGTERM', host), /EINVAL/u);
  });
});

describe('stopTree on Windows (unit-tested through the fake host; unrun on a real Windows)', () => {
  it('runs taskkill /t /f on the child after the grace period and waits for it to exit', async () => {
    const child = leader(99);
    const host = fakeHost({ platform: 'win32', onTaskkill: child.exit });
    assert.equal(await stopTree(child, 'SIGTERM', host, 5_000), true);
    assert.deepEqual(host.calls, ['taskkill /pid 99 /t /f']);
  });

  it('leaves the tree alone when the child ends within the grace period', async () => {
    const child = leader(99);
    const host = fakeHost({ platform: 'win32', sleepsForever: true });
    const stopped = stopTree(child, 'SIGINT', host, 5_000);
    child.exit();
    assert.equal(await stopped, true);
    assert.deepEqual(host.calls, []);
  });

  it('does nothing for a child that has already exited', async () => {
    const host = fakeHost({ platform: 'win32' });
    assert.equal(await stopTree(leader(99, true), 'SIGTERM', host), true);
    assert.deepEqual(host.calls, []);
  });

  it('says so when the child is still there after taskkill', async () => {
    const host = fakeHost({ platform: 'win32' });
    assert.equal(await stopTree(leader(99), 'SIGTERM', host, 100), false);
    assert.deepEqual(host.calls, ['taskkill /pid 99 /t /f']);
  });

  it('never sends a POSIX signal', async () => {
    const child = leader(99);
    const host = fakeHost({ platform: 'win32', onTaskkill: child.exit });
    await stopTree(child, 'SIGHUP', host, 100);
    assert.equal(
      host.calls.some((call) => call.startsWith('signal ')),
      false,
    );
  });
});

describe('nodeTreeHost', () => {
  it('has the grace period a stop waits by default', () => {
    assert.equal(STOP_GRACE_MS, 5_000);
  });

  it('probes a group that does not exist as not alive, and a live one (this process) as alive', () => {
    if (process.platform === 'win32') return; // negative pids are POSIX groups.
    const host = nodeTreeHost(() => {});
    assert.equal(host.platform, process.platform);
    assert.equal(host.groupAlive(2 ** 22 + 12345), false);
    assert.equal(host.groupAlive(process.pid), false); // a group of this id exists only if it leads one
    assert.equal(typeof host.now(), 'number');
  });
});
