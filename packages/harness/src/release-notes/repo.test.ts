import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, test } from 'bun:test';

import {
  addingCommit,
  changesetPath,
  formatWithRepoPrettier,
  githubToken,
  packageDirs,
  packageVersions,
  pointPackagesToNotes,
  readPendingChangesets,
  readReleaseData,
  tagCommit,
  workspacePackages,
  writeReleaseData,
} from './repo.js';
import { AUTH, HARNESS } from './test-configs.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..', '..');
const CHANGESET_CLI = path.join(REPO_ROOT, 'node_modules', '@changesets', 'cli', 'bin.js');
const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'release-notes-repo-'));
  dirs.push(dir);
  return dir;
}

function write(root: string, file: string, text: string): void {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
}

function git(root: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function initGit(root: string): void {
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'user.email', 'test@example.invalid');
  git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'config', 'tag.gpgsign', 'false');
}

function workspace(packages: Record<string, string>, extra: Record<string, unknown> = {}): string {
  const root = scratch();
  write(
    root,
    'package.json',
    JSON.stringify({
      name: 'root',
      private: true,
      workspaces: ['packages/*', 'site', '!packages/skip'],
      ...extra,
    }),
  );
  for (const [dir, name] of Object.entries(packages)) {
    write(root, `packages/${dir}/package.json`, JSON.stringify({ name, version: '0.1.0' }));
  }
  return root;
}

describe('workspace packages', () => {
  test('reads list and object workspaces, a plain directory and the root', () => {
    const root = workspace({ a: '@x/a', b: '@x/b' });
    write(root, 'site/package.json', JSON.stringify({ name: 'docs', version: '0.0.0' }));
    write(root, 'packages/not-a-package/README.md', 'x');
    expect([...workspacePackages(root)]).toEqual([
      ['@x/a', 'packages/a'],
      ['@x/b', 'packages/b'],
      ['docs', 'site'],
      ['root', '.'],
    ]);
    const objectForm = scratch();
    write(
      objectForm,
      'package.json',
      JSON.stringify({ name: 'r', workspaces: { packages: ['libs/*'] } }),
    );
    write(objectForm, 'libs/c/package.json', JSON.stringify({ name: 'c', version: '1.2.3' }));
    expect(packageVersions(objectForm, { packages: ['c'] })).toEqual(new Map([['c', '1.2.3']]));
    expect(workspacePackages(scratch())).toEqual(new Map());
  });

  test('refuses a configured package the workspace does not have, or one with no version', () => {
    const root = workspace({ a: '@x/a' });
    expect(() => packageDirs(root, { packages: ['@x/missing'] })).toThrow(
      /not a workspace package/u,
    );
    write(root, 'packages/v/package.json', JSON.stringify({ name: 'v' }));
    expect(() => packageVersions(root, { packages: ['v'] })).toThrow(/no version/u);
  });
});

describe('pending changesets', () => {
  test('reads top-level changesets, skips the README, and names a broken file', () => {
    const root = scratch();
    write(root, '.changeset/README.md', '# not a changeset');
    write(root, '.changeset/b.md', "---\n'x': patch\n---\n\nB.\n");
    write(root, '.changeset/a.md', "---\n'x': minor\n---\n\nA.\n");
    expect(readPendingChangesets(root).map((c) => c.id)).toEqual(['a', 'b']);
    write(root, '.changeset/c.md', 'no front matter');
    expect(() => readPendingChangesets(root)).toThrow(
      /^\.changeset\/c\.md: could not parse changeset/u,
    );
    expect(readPendingChangesets(scratch())).toEqual([]);
  });

  test('pre mode with the real changesets CLI: candidates list their own, the stable version lists all (noctcore/auth#261)', () => {
    const root = scratch();
    initGit(root);
    write(
      root,
      'package.json',
      JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
    );
    write(root, 'packages/a/package.json', JSON.stringify({ name: 'a', version: '0.1.0' }));
    // Without a lockfile changesets detects no workspace tool and sees only the root.
    write(root, 'package-lock.json', JSON.stringify({ lockfileVersion: 3 }));
    write(
      root,
      '.changeset/config.json',
      JSON.stringify({
        changelog: false,
        commit: false,
        fixed: [],
        linked: [],
        access: 'public',
        baseBranch: 'main',
        updateInternalDependencies: 'patch',
        ignore: [],
      }),
    );
    const changeset = (...args: string[]): void => {
      const result = spawnSync(process.execPath, [CHANGESET_CLI, ...args], {
        cwd: root,
        encoding: 'utf8',
      });
      expect({
        args,
        status: result.status,
        out: result.status === 0 ? '' : result.stderr + result.stdout,
      }).toEqual({ args, status: 0, out: '' });
    };
    const version = (): string =>
      (
        JSON.parse(readFileSync(path.join(root, 'packages/a/package.json'), 'utf8')) as {
          version: string;
        }
      ).version;
    const pending = (): string[] => readPendingChangesets(root).map((c) => c.id);
    const commit = (message: string): string => {
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', message);
      return git(root, 'rev-parse', 'HEAD');
    };

    commit('chore(repo): start');
    changeset('pre', 'enter', 'rc');
    write(root, '.changeset/one.md', "---\n'a': minor\n---\n\nFirst.\n");
    const addedOne = commit('feat(a): one');
    expect(pending()).toEqual(['one']);
    changeset('version');
    commit('Version Packages');
    expect(version()).toBe('0.2.0-rc.0');
    expect(pending()).toEqual([]);

    write(root, '.changeset/two.md', "---\n'a': patch\n---\n\nSecond.\n");
    commit('fix(a): two');
    changeset('version');
    commit('Version Packages');
    expect(version()).toBe('0.2.0-rc.1');

    changeset('pre', 'exit');
    write(root, '.changeset/three.md', "---\n'a': patch\n---\n\nThird.\n");
    commit('fix(a): three');
    expect(pending()).toEqual(['pre/one', 'pre/two', 'three']);
    // A changeset a candidate consumed was added at the top level, and its PR is looked up from there.
    expect(changesetPath('pre/one')).toBe('.changeset/one.md');
    expect(changesetPath('three')).toBe('.changeset/three.md');
    expect(addingCommit(root, 'pre/one')).toBe(addedOne);
    expect(addingCommit(root, 'never')).toBeNull();
    changeset('version');
    expect(version()).toBe('0.2.0');
    expect(pending()).toEqual([]);
  }, 60_000);
});

describe('the data file and package changelogs', () => {
  test('writes the data through the repository Prettier, and the root changelog beside it', async () => {
    const root = workspace({
      harness: '@noctcore/harness',
      mutation: '@noctcore/harness-mutation',
    });
    symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(root, 'node_modules'), 'dir');
    write(root, '.prettierrc', JSON.stringify({ printWidth: 100, singleQuote: true }));
    const data = {
      runs: [
        {
          id: '2026-12-02',
          date: '2026-12-02',
          packages: [{ name: '@noctcore/harness', version: '0.9.0' }],
          entries: [],
        },
      ],
      summarised: null,
    };
    await writeReleaseData(root, HARNESS, data);
    const written = readFileSync(path.join(root, 'changelog/releases.json'), 'utf8');
    expect(written).toBe(
      '{\n  "runs": [\n    {\n      "id": "2026-12-02",\n      "date": "2026-12-02",\n      "packages": [{ "name": "@noctcore/harness", "version": "0.9.0" }],\n      "entries": []\n    }\n  ],\n  "summarised": null\n}\n',
    );
    expect(readReleaseData(root, HARNESS)).toEqual(data);
    expect(readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8')).toContain('## 2026-12-02');
  });

  test('without Prettier the data is plain two-space JSON', async () => {
    const root = workspace({ harness: '@noctcore/harness' });
    expect(await formatWithRepoPrettier(root, path.join(root, 'x.json'), '{}')).toBeNull();
    await writeReleaseData(root, HARNESS, { runs: [], summarised: null });
    expect(readFileSync(path.join(root, 'changelog/releases.json'), 'utf8')).toBe(
      '{\n  "runs": [],\n  "summarised": null\n}\n',
    );
  });

  test('reads a missing data file as empty and names a broken one', () => {
    const root = scratch();
    expect(readReleaseData(root, AUTH)).toEqual({ versions: [], summarised: null });
    write(root, 'changelog/releases.json', '{"runs":[]}');
    expect(() => readReleaseData(root, AUTH)).toThrow(
      /^changelog\/releases\.json: a fixed release data file has "versions"/u,
    );
  });

  test('fixed: every package section points at the version release, safely twice', () => {
    const root = workspace({ auth: '@noctcore/auth', 'auth-redis': '@noctcore/auth-redis' });
    const config = { ...AUTH, packages: ['@noctcore/auth', '@noctcore/auth-redis'] };
    write(
      root,
      'packages/auth/CHANGELOG.md',
      '# @noctcore/auth\n\n## 0.13.0\n\n### Minor Changes\n\n- Add x.\n',
    );
    write(
      root,
      'packages/auth-redis/CHANGELOG.md',
      '# @noctcore/auth-redis\n\n## 0.13.0\n\nNo changes in this release.\n',
    );
    expect(pointPackagesToNotes(root, config, { version: '0.13.0' })).toHaveLength(2);
    const auth = readFileSync(path.join(root, 'packages/auth/CHANGELOG.md'), 'utf8');
    expect(auth).toContain(
      '## 0.13.0\n\nRelease notes for every `@noctcore/auth*` package in 0.13.0',
    );
    expect(readFileSync(path.join(root, 'packages/auth-redis/CHANGELOG.md'), 'utf8')).toContain(
      '## 0.13.0\n\nNo changes of its own: every `@noctcore/auth*` package is released together.',
    );
    expect(pointPackagesToNotes(root, config, { version: '0.13.0' })).toEqual([]);
  });

  test('independent: only the packages the run published get the run pointer', () => {
    const root = workspace({
      harness: '@noctcore/harness',
      mutation: '@noctcore/harness-mutation',
    });
    write(
      root,
      'packages/harness/CHANGELOG.md',
      '# @noctcore/harness\n\n## 0.10.0\n\n### Minor Changes\n\n- Add x.\n',
    );
    write(
      root,
      'packages/mutation/CHANGELOG.md',
      '# @noctcore/harness-mutation\n\n## 0.2.0\n\n- Old.\n',
    );
    const changed = pointPackagesToNotes(root, HARNESS, {
      runId: '2026-12-03',
      packages: [{ name: '@noctcore/harness', version: '0.10.0' }],
    });
    expect(changed).toEqual([path.join(root, 'packages/harness/CHANGELOG.md')]);
    expect(readFileSync(changed[0] ?? '', 'utf8')).toContain(
      '## 0.10.0\n\nRelease notes for the publish run with this version',
    );
    expect(
      pointPackagesToNotes(root, HARNESS, {
        runId: '2026-12-03',
        packages: [{ name: '@noctcore/harness', version: '0.10.0' }],
      }),
    ).toEqual([]);
  });
});

describe('git and tokens', () => {
  test('tagCommit reads a tag and is null without one', () => {
    const root = scratch();
    initGit(root);
    write(root, 'a.txt', 'a');
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'chore(repo): a');
    git(root, 'tag', '@x/a@1.0.0');
    expect(tagCommit(root, '@x/a@1.0.0')).toBe(git(root, 'rev-parse', 'HEAD'));
    expect(tagCommit(root, 'missing')).toBeNull();
  });

  test('githubToken prefers the environment and uses the gh login only when allowed', () => {
    expect(githubToken({ GITHUB_TOKEN: 'a', GH_TOKEN: 'b' }, { allowGhCli: false })).toBe('a');
    expect(githubToken({ GH_TOKEN: 'b' }, { allowGhCli: false })).toBe('b');
    expect(githubToken({ GITHUB_TOKEN: '' }, { allowGhCli: false })).toBeNull();
    expect(githubToken({}, { allowGhCli: true, ghToken: () => ' gho_x\n' })).toBe('gho_x');
    expect(githubToken({}, { allowGhCli: true, ghToken: () => null })).toBeNull();
  });
});

describe('addingCommit on a merged side branch', () => {
  test('finds the commit that added a changeset a plain git log hides by history simplification', () => {
    const root = scratch();
    const run = (...args: string[]): string => {
      const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
      if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
      return result.stdout.trim();
    };
    run('init', '-q', '-b', 'main');
    run('config', 'user.name', 'Test');
    run('config', 'user.email', 'test@example.invalid');
    run('config', 'commit.gpgsign', 'false');
    write(root, 'a.txt', 'a\n');
    run('add', '-A');
    run('commit', '-q', '-m', 'start');
    run('checkout', '-q', '-b', 'side');
    write(root, '.changeset/side.md', "---\n'a': patch\n---\n\nSide.\n");
    run('add', '-A');
    run('commit', '-q', '-m', 'add changeset');
    const added = run('rev-parse', 'HEAD');
    run('rm', '-q', '.changeset/side.md');
    run('commit', '-q', '-m', 'Version Packages');
    run('checkout', '-q', 'main');
    write(root, 'b.txt', 'b\n');
    run('add', '-A');
    run('commit', '-q', '-m', 'unrelated');
    run('merge', '-q', '--no-ff', '-m', 'merge side', 'side');
    expect(run('log', '--diff-filter=A', '--format=%H', '--', '.changeset/side.md')).toBe('');
    expect(addingCommit(root, 'side')).toBe(added);
  });
});
