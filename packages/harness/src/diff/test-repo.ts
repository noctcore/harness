import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** A throwaway git repo for tests, in `os.tmpdir()`. */
export class TestRepo {
  readonly dir = mkdtempSync(join(tmpdir(), 'harness-diff-'));

  constructor() {
    this.git('init', '-q', '-b', 'main');
    this.git('config', 'user.name', 'Test');
    this.git('config', 'user.email', 'test@example.invalid');
    this.git('config', 'commit.gpgsign', 'false');
  }

  git(...args: string[]): string {
    return this.gitWithInput(undefined, ...args);
  }

  private gitWithInput(input: string | undefined, ...args: string[]): string {
    const result = spawnSync('git', args, { cwd: this.dir, encoding: 'utf8', input });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  }

  write(path: string, content: string | Uint8Array): void {
    mkdirSync(dirname(join(this.dir, path)), { recursive: true });
    writeFileSync(join(this.dir, path), content);
  }

  commit(message = 'chore(repo): change'): string {
    this.git('add', '-A');
    this.git('commit', '-q', '--allow-empty', '-m', message);
    return this.git('rev-parse', 'HEAD');
  }

  /**
   * Commit files straight into the index, never through the working tree, so a path that
   * the OS cannot hold as a file name (a `"`, a tab or a newline, which Windows refuses)
   * still reaches git: `hash-object -w`, `update-index --cacheinfo`, then a commit.
   *
   * `core.protectNTFS=false` is scoped to these calls: Git for Windows enables it by default
   * and then rejects such names in `update-index`. The committed paths are never checked
   * out, so nothing else is affected.
   */
  commitBlobs(files: Readonly<Record<string, string>>, message = 'chore(repo): change'): string {
    for (const [path, content] of Object.entries(files)) {
      const sha = this.gitWithInput(content, 'hash-object', '-w', '--stdin');
      this.git(
        '-c',
        'core.protectNTFS=false',
        'update-index',
        '--add',
        '--cacheinfo',
        `100644,${sha},${path}`,
      );
    }
    this.git('-c', 'core.protectNTFS=false', 'commit', '-q', '-m', message);
    return this.git('rev-parse', 'HEAD');
  }

  remove(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

/** `n` numbered lines, `prefix` + 1..n, one per line. */
export function lines(prefix: string, n: number): string {
  return Array.from({ length: n }, (_, i) => `${prefix}${i + 1}\n`).join('');
}
