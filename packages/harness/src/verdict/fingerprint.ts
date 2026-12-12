/**
 * The identity of a working tree: the commit it sits on plus a digest over the
 * content of every tracked and every untracked-but-not-ignored file. An
 * uncommitted edit changes the fingerprint and a gitignored build artifact does
 * not, so a verdict pinned to `{ commit, fingerprint }` is a verdict about
 * exactly the code that was read.
 *
 * The digest is `sha256` over `path \0 sha256(content) \0` per entry, in path
 * order. The commit is reported beside it and is not part of the digest.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface IFileDigest {
  readonly path: string;
  readonly sha: string;
}

export interface ITreeFingerprint {
  readonly commit: string;
  readonly fingerprint: string;
}

/** The git and file reads a fingerprint needs, injectable for tests. */
export interface IFingerprintDeps {
  /** Tracked and untracked, not ignored, repo-relative paths. Throws when `cwd` is not a repo. */
  listFiles: (cwd: string) => string[];
  /** The file's bytes, or `null` for anything that is not a readable regular file. */
  readFile: (absolutePath: string) => Buffer | null;
  /** `git rev-parse HEAD`, or `unknown` when git cannot say. */
  headCommit: (cwd: string) => string;
}

/** Digest the entries: order-independent, a plain code-unit comparison on the path. */
export function hashEntries(entries: readonly IFileDigest[]): string {
  const hash = createHash('sha256');
  for (const entry of [...entries].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  )) {
    hash.update(entry.path);
    hash.update('\0');
    hash.update(entry.sha);
    hash.update('\0');
  }
  return hash.digest('hex');
}

export const nodeFingerprintDeps: IFingerprintDeps = {
  listFiles(cwd) {
    const out = execFileSync('git', ['ls-files', '-c', '-o', '--exclude-standard', '-z'], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.split('\0').filter((entry) => entry !== '');
  },
  readFile(absolutePath) {
    // Open once and ask the descriptor, so the file that is checked is the file
    // that is read. A submodule, a directory, a dangling link or a path deleted
    // between the listing and the read is skipped rather than thrown on: the
    // point is to notice change, and both sides of a comparison skip the same way.
    // O_NONBLOCK keeps a FIFO from blocking the open; Windows has neither the flag nor FIFOs.
    let fd: number;
    try {
      fd = openSync(absolutePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    } catch {
      return null;
    }
    try {
      return fstatSync(fd).isFile() ? readFileSync(fd) : null;
    } catch {
      return null;
    } finally {
      closeSync(fd);
    }
  },
  headCommit(cwd) {
    try {
      return execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      return 'unknown';
    }
  },
};

/** The commit and content fingerprint of the tree at `cwd`. */
export function treeFingerprint(
  cwd: string,
  deps: IFingerprintDeps = nodeFingerprintDeps,
): ITreeFingerprint {
  const entries: IFileDigest[] = [];
  for (const path of deps.listFiles(cwd)) {
    const bytes = deps.readFile(join(cwd, path));
    if (bytes === null) continue;
    entries.push({ path, sha: createHash('sha256').update(bytes).digest('hex') });
  }
  return { commit: deps.headCommit(cwd), fingerprint: hashEntries(entries) };
}
