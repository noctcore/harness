/*
 * An interrupt in a bare `node` process: the built dist, a script that awaits
 * spawnStryker (stdio inherited) and prints the verdict. Only unref'd handles
 * (signal listeners, the stop's timers) remain once the fake Stryker leader has
 * exited, so a run that did not hold the event loop open would end before it
 * settled: no verdict line, a stubborn grandchild left alive.
 */
import { spawn, spawnSync } from 'node:child_process';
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
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const PKG_ROOT = path.resolve(import.meta.dirname, '..');
const DIST_INDEX = path.join(PKG_ROOT, 'dist', 'index.js');
const POSIX = process.platform !== 'win32';

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'harness-mutation-interrupt-')));
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

// Always rebuilt: a stale dist would test yesterday's code.
beforeAll(() => {
  const build = spawnSync('bun', ['run', 'build'], { cwd: PKG_ROOT, encoding: 'utf8' });
  if (build.status !== 0) throw new Error(`tsup build failed:\n${build.stdout}\n${build.stderr}`);
}, 120_000);

/** The leader exits at once on its signal; the grandchild runs `grandchildBody`. */
const LEADER = [
  "const { spawn } = require('node:child_process');",
  "const { writeFileSync } = require('node:fs');",
  'const dir = process.argv[2];',
  'const body = process.argv[3];',
  "const grandchild = spawn(process.execPath, ['-e', body, dir + '/ready'], { stdio: 'ignore' });",
  "writeFileSync(dir + '/pid', String(grandchild.pid));",
  "process.on('SIGTERM', () => process.exit(0));",
  'setInterval(() => {}, 1000);',
  '',
].join('\n');

const READY = "require('node:fs').writeFileSync(process.argv[1], 'ready');";
const DIES_SLOWLY = `process.on('SIGTERM', () => setTimeout(() => process.exit(0), 400)); ${READY} setInterval(() => {}, 1000);`;
const IGNORES_SIGTERM = `process.on('SIGTERM', () => {}); ${READY} setInterval(() => {}, 1000);`;

const SCRIPT = (dir: string, body: string): string => `
import { finishVerdict, spawnStryker } from ${JSON.stringify(pathToFileURL(DIST_INDEX).href)};
const result = await spawnStryker(${JSON.stringify(path.join(dir, 'leader.cjs'))}, [${JSON.stringify(dir)}, ${JSON.stringify(body)}], ${JSON.stringify(dir)}, false, { graceMs: 600, note: () => {} });
const verdict = { status: 'blocked', reason: 'interrupted by ' + result.interrupted, interrupted: result.interrupted };
const { lines, exitCode } = finishVerdict('mutation-x', verdict, { exitOnInterrupt: true });
for (const line of lines) console.log(line);
process.exitCode = exitCode;
`;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function interrupted(
  body: string,
): Promise<{ out: string; code: number | null; grandchild: number }> {
  const dir = path.join(scratch, String(Math.random()).slice(2));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'leader.cjs'), LEADER);
  writeFileSync(path.join(dir, 'run.mjs'), SCRIPT(dir, body));
  const child = spawn('node', [path.join(dir, 'run.mjs')], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let out = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (out += chunk));
  const deadline = Date.now() + 15_000;
  while (!(existsSync(path.join(dir, 'ready')) && existsSync(path.join(dir, 'pid')))) {
    if (Date.now() > deadline) throw new Error('the fake Stryker never became ready');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const grandchild = Number(readFileSync(path.join(dir, 'pid'), 'utf8'));
  child.kill('SIGTERM');
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
  return { out, code, grandchild };
}

describe('an interrupt of a bare node process', () => {
  test.skipIf(!POSIX)(
    'prints the blocked verdict and exits 143 with a slowly dying grandchild',
    async () => {
      const { out, code, grandchild } = await interrupted(DIES_SLOWLY);
      expect(out).toContain('mutation-x: blocked (interrupted by SIGTERM)');
      expect(code).toBe(143);
      expect(alive(grandchild)).toBe(false);
    },
    30_000,
  );

  test.skipIf(!POSIX)(
    'SIGKILLs a grandchild that ignores SIGTERM, then prints the verdict',
    async () => {
      const { out, code, grandchild } = await interrupted(IGNORES_SIGTERM);
      expect(out).toContain('mutation-x: blocked (interrupted by SIGTERM)');
      expect(code).toBe(143);
      expect(alive(grandchild)).toBe(false);
    },
    30_000,
  );
});
