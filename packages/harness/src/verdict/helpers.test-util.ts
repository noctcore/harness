/** Throwaway git repos for the verdict tests. */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const made: string[] = [];

export function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

export function writeIn(root: string, rel: string, content: string): void {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, 'utf8');
}

/** A repo on branch `main` with one commit; `.verdicts/` and `*.log` are ignored. */
export function makeRepo(commit = true): string {
  const repo = mkdtempSync(path.join(tmpdir(), 'harness-verdict-'));
  made.push(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  writeIn(repo, '.gitignore', '.verdicts/\n*.log\n');
  writeIn(repo, 'a.txt', 'alpha\n');
  if (commit) {
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'chore(repo): first');
  }
  return repo;
}

export function cleanupRepos(): void {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
}
