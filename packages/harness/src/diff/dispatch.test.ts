import { describe, expect, test } from 'bun:test';

import { type CliIO, runCli } from '../cli.js';

function io(): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      cwd: process.cwd(),
      read: () => null,
      spawn: () => {
        throw new Error('diff must not spawn through the check runner');
      },
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    },
  };
}

describe('runCli diff', () => {
  test('hands the arguments after the diff token to the diff command', async () => {
    const h = io();
    expect(await runCli(['diff', 'budget', '--help'], h.io)).toBe(0);
    expect(h.out.join('\n')).toContain('harness diff budget');
  });

  test('a missing or unknown subcommand is a usage error, exit 2', async () => {
    const none = io();
    expect(await runCli(['diff'], none.io)).toBe(2);
    expect(none.err.join('\n')).toContain('a subcommand is required');
    const unknown = io();
    expect(await runCli(['diff', 'nope'], unknown.io)).toBe(2);
    expect(unknown.err.join('\n')).toContain('unknown subcommand nope');
  });

  test('diff guard is a subcommand, with its help', async () => {
    const h = io();
    expect(await runCli(['diff', 'guard', '--help'], h.io)).toBe(0);
    expect(h.out.join('\n')).toContain('harness diff guard');
  });

  test('the top-level help lists diff budget and diff guard', async () => {
    const h = io();
    expect(await runCli(['--help'], h.io)).toBe(0);
    expect(h.out.join('\n')).toContain('harness diff budget');
    expect(h.out.join('\n')).toContain('harness diff guard');
  });
});
