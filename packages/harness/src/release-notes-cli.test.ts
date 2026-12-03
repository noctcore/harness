/*
 * `harness release-notes` end to end in throwaway repositories: real git, the
 * real changesets CLI (version step), the changelog function from source, and
 * a fake `gh` and GitHub API, so nothing leaves the machine.
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, test } from 'bun:test';

import type { GitHubApi } from './release-notes/origins.js';
import { type ReleaseNotesIO, runReleaseNotesCli, type SpawnResult } from './release-notes-cli.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const CHANGELOG_SOURCE = path.resolve(import.meta.dirname, 'changesets-changelog.ts');
const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function write(root: string, file: string, text: string): void {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
}

function read(root: string, file: string): string {
  return readFileSync(path.join(root, file), 'utf8');
}

function git(root: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function commit(root: string, message: string): string {
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
}

interface RepoOptions {
  readonly shape: 'fixed' | 'independent';
  readonly packages: Record<string, string>;
  readonly config?: Record<string, unknown>;
}

/** A repository with packages at 0.1.0, the release notes configuration and changesets set up. */
function repo(options: RepoOptions): string {
  const root = mkdtempSync(path.join(tmpdir(), 'release-notes-cli-'));
  dirs.push(root);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'user.email', 'test@example.invalid');
  git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'config', 'tag.gpgsign', 'false');
  symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(root, 'node_modules'), 'dir');
  write(root, '.gitignore', 'node_modules\n');
  write(
    root,
    'package.json',
    JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
  );
  write(root, 'package-lock.json', JSON.stringify({ lockfileVersion: 3 }));
  write(root, '.prettierrc', JSON.stringify({ printWidth: 100 }));
  const names = Object.values(options.packages);
  for (const [dir, name] of Object.entries(options.packages)) {
    write(
      root,
      `packages/${dir}/package.json`,
      JSON.stringify({ name, version: '0.1.0' }, null, 2),
    );
  }
  write(root, '.changeset/changelog.mjs', `export * from ${JSON.stringify(CHANGELOG_SOURCE)};\n`);
  write(
    root,
    '.changeset/config.json',
    JSON.stringify({
      changelog: './changelog.mjs',
      commit: false,
      fixed: options.shape === 'fixed' ? [names] : [],
      linked: [],
      access: 'public',
      baseBranch: 'main',
      updateInternalDependencies: 'patch',
      ignore: [],
      prettier: false,
    }),
  );
  write(
    root,
    '.noctcore/release-notes.json',
    JSON.stringify({
      repo: 'acme/tools',
      site: 'https://acme.dev/tools',
      shape: options.shape,
      packages: names,
      ...options.config,
    }),
  );
  commit(root, 'chore(repo): start');
  return root;
}

interface Harness {
  readonly io: Partial<ReleaseNotesIO>;
  readonly out: string[];
  readonly err: string[];
  readonly gh: { args: readonly string[]; notes?: string }[];
}

/** A release the fake `gh` has: a tag alone (titled by it, empty body), or with its title and body. */
type ExistingRelease =
  string | { readonly tag: string; readonly name: string; readonly body: string };

/** IO with a fake `gh` (releases in `existing` exist) and a fake GitHub API (every commit is PR 7, closing #3). */
function harness(
  root: string,
  env: Record<string, string> = {},
  existing: readonly ExistingRelease[] = [],
): Harness {
  const out: string[] = [];
  const err: string[] = [];
  const gh: Harness['gh'] = [];
  const github: GitHubApi = {
    pullForCommit: () => Promise.resolve(7),
    closingIssues: () => Promise.resolve([3]),
    releaseDate: (tag) => Promise.resolve(tag.endsWith('@0.2.0') ? '2026-11-17T20:11:50Z' : null),
  };
  const spawn: ReleaseNotesIO['spawn'] = (command, args, options): SpawnResult => {
    if (command !== 'gh') {
      const result = spawnSync(command, args, {
        cwd: options.cwd,
        env: options.env as NodeJS.ProcessEnv,
        encoding: 'utf8',
      });
      if (result.status !== 0) err.push(result.stderr);
      return { status: result.status, stdout: result.stdout };
    }
    const notesAt = args.indexOf('--notes-file');
    gh.push({
      args,
      notes: notesAt < 0 ? undefined : readFileSync(args[notesAt + 1] ?? '', 'utf8'),
    });
    if (args[1] === 'view') {
      const found = existing
        .map((release) =>
          typeof release === 'string' ? { tag: release, name: release, body: '' } : release,
        )
        .find((release) => release.tag === args[2]);
      if (found === undefined) return { status: 1, stdout: '' };
      return {
        status: 0,
        stdout: JSON.stringify({ tagName: found.tag, name: found.name, body: found.body }),
      };
    }
    return { status: 0, stdout: '' };
  };
  return {
    out,
    err,
    gh,
    io: {
      cwd: root,
      env: { PATH: process.env['PATH'], HOME: process.env['HOME'], GITHUB_ACTIONS: 'true', ...env },
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      spawn,
      github,
      fetch: () => Promise.reject(new Error('no network in tests')),
      now: () => new Date('2026-12-03T10:00:00Z'),
    },
  };
}

describe('the fixed shape, end to end', () => {
  test('version, render, release, and a recovery run', async () => {
    const root = repo({
      shape: 'fixed',
      packages: { core: '@acme/core', extra: '@acme/extra' },
      config: { label: '`@acme/*`', preOneWarning: 'Early 0.x releases may break.' },
    });
    write(
      root,
      '.changeset/new-flag.md',
      "---\n'@acme/core': minor\n---\n\nAdd the `--fast` flag.\n\nBehaviour change: the default run is now parallel.\n\nDocs: /guides/fast/\n\nThe flag skips the slow checks.\n",
    );
    write(root, '.changeset/empty.md', '---\n---\n');
    commit(root, 'feat(core): add the fast flag');

    const step = harness(root);
    expect(await runReleaseNotesCli(['version'], step.io)).toBe(0);
    expect(step.err.join('\n')).toBe('');
    expect(JSON.parse(read(root, 'packages/extra/package.json')).version).toBe('0.2.0');
    const data = JSON.parse(read(root, 'changelog/releases.json')) as {
      versions: { version: string; date: string; entries: Record<string, unknown>[] }[];
    };
    expect(data.versions[0]).toMatchObject({ version: '0.2.0', date: '2026-12-03' });
    expect(data.versions[0]?.entries).toEqual([
      expect.objectContaining({
        kind: 'behaviour',
        packages: ['@acme/core'],
        summary: 'Add the `--fast` flag.',
        docs: '/guides/fast/',
        pr: 7,
        issues: [3],
      }),
    ]);
    expect(read(root, 'CHANGELOG.md')).toContain('## 0.2.0 (2026-12-03)');
    const core = read(root, 'packages/core/CHANGELOG.md');
    expect(core).toContain('## 0.2.0\n\nRelease notes for every `@acme/*` package in 0.2.0');
    expect(core).toContain(
      '- Add the `--fast` flag. ([#7](https://github.com/acme/tools/pull/7), [docs](https://acme.dev/tools/guides/fast/))',
    );
    expect(read(root, 'packages/extra/CHANGELOG.md')).toContain(
      'No changes of its own: every `@acme/*` package is released together.',
    );
    expect(existsSync(path.join(root, '.changeset/new-flag.md'))).toBe(false);
    commit(root, 'Version Packages');

    const rendered = harness(root);
    expect(await runReleaseNotesCli(['render'], rendered.io)).toBe(0);
    const notes = `${rendered.out.join('\n')}\n`;
    expect(notes).toBe(`> [!WARNING]
> Early 0.x releases may break.

Every package is released at 0.2.0, and they are meant to be upgraded together: \`@acme/core\`, \`@acme/extra\`.

### Behaviour changes and actions needed

- \`@acme/core\`: Add the \`--fast\` flag. ([#7](https://github.com/acme/tools/pull/7), [docs](https://acme.dev/tools/guides/fast/))

  **Behaviour change:** the default run is now parallel.

  <details><summary>Details</summary>

  The flag skips the slow checks.

  </details>

The full history is on the [changelog page](https://acme.dev/tools/changelog/) and in [CHANGELOG.md](https://github.com/acme/tools/blob/main/CHANGELOG.md).
`);

    const publish = harness(root, {
      PUBLISHED_PACKAGES:
        '[{"name":"@acme/core","version":"0.2.0"},{"name":"@acme/extra","version":"0.2.0"}]',
      GITHUB_SHA: 'f00d',
    });
    expect(await runReleaseNotesCli(['release'], publish.io)).toBe(0);
    expect(publish.gh.map((call) => call.args.join(' '))).toEqual([
      'release view v0.2.0 --json tagName,name,body',
      expect.stringMatching(
        /^release create v0\.2\.0 --target f00d --title v0\.2\.0 --notes-file \S+ --latest$/u,
      ),
    ]);
    expect(publish.gh[1]?.notes).toBe(notes);

    const again = harness(
      root,
      { PUBLISHED_PACKAGES: '[{"name":"@acme/core","version":"0.2.0"}]' },
      [{ tag: 'v0.2.0', name: 'v0.2.0', body: notes }],
    );
    expect(await runReleaseNotesCli(['release'], again.io)).toBe(0);
    expect(again.out).toEqual(['release-notes: the release v0.2.0 exists, nothing to do']);

    // A release under the tag that is not this one fails loudly instead.
    for (const other of [
      { tag: 'v0.2.0', name: 'v0.2.0', body: 'Every package is released at 0.1.9, and so on.' },
      { tag: 'v0.2.0', name: 'Something else', body: notes },
    ]) {
      const clash = harness(
        root,
        { PUBLISHED_PACKAGES: '[{"name":"@acme/core","version":"0.2.0"}]' },
        [other],
      );
      expect(await runReleaseNotesCli(['release'], clash.io)).toBe(1);
      expect(clash.err.join('\n')).toContain(
        'a release tagged v0.2.0 exists but does not cover this release',
      );
      expect(clash.gh.some((call) => call.args[1] === 'create')).toBe(false);
    }

    const wrong = harness(root, {
      PUBLISHED_PACKAGES: '[{"name":"@acme/core","version":"0.1.0"}]',
    });
    expect(await runReleaseNotesCli(['release'], wrong.io)).toBe(1);
    expect(wrong.err).toEqual(['release-notes: no package was published at 0.2.0']);

    const noTag = harness(root);
    expect(await runReleaseNotesCli(['release', '--recover'], noTag.io)).toBe(1);
    expect(noTag.err[0]).toContain('there is no tag @acme/core@0.2.0');

    git(root, 'tag', '@acme/core@0.2.0');
    const recover = harness(root, { RELEASE_RECOVER: 'true' });
    expect(await runReleaseNotesCli(['release'], recover.io)).toBe(0);
    expect(recover.gh.at(-1)?.args.slice(0, 5)).toEqual([
      'release',
      'create',
      'v0.2.0',
      '--target',
      git(root, 'rev-parse', 'HEAD'),
    ]);

    const oldFormat = harness(root, { RELEASE_RECOVER: 'true' }, ['@acme/core@0.2.0']);
    expect(await runReleaseNotesCli(['release'], oldFormat.io)).toBe(0);
    expect(oldFormat.out).toEqual([
      'release-notes: v0.2.0 was released as @acme/core@0.2.0 before this format; nothing to recover',
    ]);
  }, 60_000);
});

describe('the independent shape, end to end', () => {
  test('two runs on one day get the date and the date with .2, each released once', async () => {
    const root = repo({ shape: 'independent', packages: { cli: '@acme/cli', lib: '@acme/lib' } });
    write(
      root,
      '.changeset/lib-fix.md',
      "---\n'@acme/lib': patch\n---\n\nFix the parser on CRLF input.\n",
    );
    commit(root, 'fix(lib): crlf');

    const first = harness(root);
    expect(await runReleaseNotesCli(['version'], first.io)).toBe(0);
    expect(first.err.join('\n')).toBe('');
    expect(JSON.parse(read(root, 'packages/cli/package.json')).version).toBe('0.1.0');
    commit(root, 'Version Packages');

    write(
      root,
      '.changeset/cli-new.md',
      "---\n'@acme/cli': minor\n'@acme/lib': minor\n---\n\nAdd `acme watch`.\n",
    );
    commit(root, 'feat(cli): watch');
    const second = harness(root);
    expect(await runReleaseNotesCli(['version'], second.io)).toBe(0);
    commit(root, 'Version Packages');

    const data = JSON.parse(read(root, 'changelog/releases.json')) as {
      runs: { id: string; packages: unknown[] }[];
    };
    expect(data.runs.map((run) => [run.id, run.packages])).toEqual([
      [
        '2026-12-03.2',
        [
          { name: '@acme/cli', version: '0.2.0' },
          { name: '@acme/lib', version: '0.2.0' },
        ],
      ],
      ['2026-12-03', [{ name: '@acme/lib', version: '0.1.1' }]],
    ]);
    expect(read(root, 'packages/lib/CHANGELOG.md')).toContain(
      '## 0.2.0\n\nRelease notes for the publish run with this version',
    );
    expect(read(root, 'packages/lib/CHANGELOG.md')).toContain(
      '## 0.1.1\n\nRelease notes for the publish run with this version',
    );

    const rendered = harness(root);
    expect(await runReleaseNotesCli(['render', '2026-12-03'], rendered.io)).toBe(0);
    expect(rendered.out.join('\n')).toBe(`This run published \`@acme/lib\` 0.1.1.

### Fixes

- \`@acme/lib\`: Fix the parser on CRLF input. ([#7](https://github.com/acme/tools/pull/7))

The full history is on the [changelog page](https://acme.dev/tools/changelog/) and in [CHANGELOG.md](https://github.com/acme/tools/blob/main/CHANGELOG.md).`);

    const out = path.join(root, 'notes.md');
    expect(await runReleaseNotesCli(['render', '--out', out], harness(root).io)).toBe(0);
    expect(readFileSync(out, 'utf8')).toContain(
      'This run published `@acme/cli` 0.2.0 and `@acme/lib` 0.2.0.',
    );

    const publish = harness(root, {
      PUBLISHED_PACKAGES:
        '[{"name":"@acme/lib","version":"0.2.0"},{"name":"@acme/cli","version":"0.2.0"}]',
      GITHUB_SHA: 'beef',
    });
    expect(await runReleaseNotesCli(['release'], publish.io)).toBe(0);
    expect(publish.gh.at(-1)?.args.join(' ')).toMatch(
      /^release create 2026-12-03\.2 --target beef --title 2026-12-03\.2 --notes-file \S+ --latest$/u,
    );
    expect(publish.gh.at(-1)?.notes).toContain(
      '### New\n\n- `@acme/cli`, `@acme/lib`: Add `acme watch`.',
    );

    const partial = harness(root, {
      PUBLISHED_PACKAGES: '[{"name":"@acme/lib","version":"0.2.0"}]',
    });
    expect(await runReleaseNotesCli(['release'], partial.io)).toBe(1);

    const unchanged = harness(root);
    expect(await runReleaseNotesCli(['version'], unchanged.io)).toBe(0);
    expect(unchanged.out).toEqual([
      'release-notes: no pending changesets, so the notes are unchanged',
    ]);

    git(root, 'tag', '@acme/cli@0.2.0');
    const halfTagged = harness(root, { RELEASE_RECOVER: 'true' });
    expect(await runReleaseNotesCli(['release'], halfTagged.io)).toBe(1);
    expect(halfTagged.err[0]).toContain('is missing the tags @acme/lib@0.2.0');
  }, 60_000);
});

describe('check, changelog and backfill', () => {
  test('check refuses an unknown package, a mislabel and a broken file, and passes good ones', async () => {
    const root = repo({ shape: 'independent', packages: { cli: '@acme/cli' } });
    write(root, '.changeset/good.md', "---\n'@acme/cli': patch\n---\n\nFix x.\n");
    const ok = harness(root);
    expect(await runReleaseNotesCli(['check'], ok.io)).toBe(0);
    expect(ok.out).toEqual(['changesets ok: 1 pending']);

    write(
      root,
      '.changeset/typo.md',
      "---\n'@acme/clii': patch\n---\n\nFix y.\n\nBehaviour change. Old input fails.\n",
    );
    const bad = harness(root);
    expect(await runReleaseNotesCli(['check'], bad.io)).toBe(1);
    expect(bad.err[0]).toContain(
      '.changeset/typo.md: names "@acme/clii", which is not a package this repository releases',
    );
    expect(bad.err[0]).toContain(
      '.changeset/typo.md: write "Behaviour change" as "Behaviour change: "',
    );

    write(root, '.changeset/typo.md', 'no front matter');
    const broken = harness(root);
    expect(await runReleaseNotesCli(['check'], broken.io)).toBe(1);
    expect(broken.err[0]).toContain('.changeset/typo.md: could not parse changeset');
  }, 30_000);

  test('changelog writes the root changelog from the data and --check compares it', async () => {
    const root = repo({ shape: 'independent', packages: { cli: '@acme/cli' } });
    write(
      root,
      'changelog/releases.json',
      JSON.stringify({
        runs: [
          {
            id: '2026-12-01',
            date: '2026-12-01',
            packages: [{ name: '@acme/cli', version: '0.1.0' }],
            entries: [],
          },
        ],
        summarised: null,
      }),
    );
    expect(await runReleaseNotesCli(['changelog', '--check'], harness(root).io)).toBe(1);
    expect(await runReleaseNotesCli(['changelog'], harness(root).io)).toBe(0);
    const checked = harness(root);
    expect(await runReleaseNotesCli(['changelog', '--check'], checked.io)).toBe(0);
    expect(checked.out).toEqual(['release-notes: CHANGELOG.md matches changelog/releases.json']);
  }, 30_000);

  test('backfill rebuilds runs from Version Packages commits, dated by their releases', async () => {
    const root = repo({ shape: 'independent', packages: { cli: '@acme/cli', lib: '@acme/lib' } });
    write(root, '.changeset/one.md', "---\n'@acme/lib': minor\n---\n\nAdd a lexer.\n");
    commit(root, 'feat(lib): lexer');
    expect(await runReleaseNotesCli(['version'], harness(root).io)).toBe(0);
    commit(root, 'Version Packages (#2)');
    write(root, '.changeset/two.md', "---\n'@acme/cli': patch\n---\n\nFix the exit code.\n");
    commit(root, 'fix(cli): exit code');
    expect(await runReleaseNotesCli(['version'], harness(root).io)).toBe(0);
    commit(root, 'Version Packages');
    rmSync(path.join(root, 'changelog'), { recursive: true });

    const filled = harness(root);
    expect(await runReleaseNotesCli(['backfill'], filled.io)).toBe(0);
    const data = JSON.parse(read(root, 'changelog/releases.json')) as {
      runs: { id: string; entries: { summary: string; pr: number }[] }[];
    };
    const commitDay = git(root, 'show', '-s', '--format=%cI', 'HEAD').slice(0, 10);
    expect(data.runs.map((run) => run.id)).toEqual([commitDay, '2026-11-17']);
    expect(data.runs[1]?.entries[0]).toMatchObject({ summary: 'Add a lexer.', pr: 7 });
    expect(filled.err).toEqual([
      `release-notes: no GitHub release @acme/cli@0.1.1: dated by its commit, ${commitDay}`,
    ]);

    const offline = harness(root);
    expect(
      await runReleaseNotesCli(['backfill', '--offline'], { ...offline.io, github: undefined }),
    ).toBe(0);
    const noToken = harness(root);
    expect(await runReleaseNotesCli(['backfill'], { ...noToken.io, github: undefined })).toBe(1);
    expect(noToken.err[0]).toContain('backfill needs the GitHub API');
  }, 60_000);

  test('backfill finds a Version Packages commit that history simplification hides (noctcore/harness#52)', async () => {
    const root = repo({ shape: 'independent', packages: { cli: '@acme/cli' } });
    // The release happens on a side branch; main moves on and merges it. The merge is
    // identical to its first parent for `.changeset/*.md`, so a plain `git log` skips the side.
    git(root, 'checkout', '-q', '-b', 'release');
    write(root, '.changeset/one.md', "---\n'@acme/cli': minor\n---\n\nAdd a lexer.\n");
    commit(root, 'feat(cli): lexer');
    expect(await runReleaseNotesCli(['version'], harness(root).io)).toBe(0);
    const versionCommit = commit(root, 'Version Packages');
    git(root, 'checkout', '-q', 'main');
    write(root, 'README.md', 'unrelated\n');
    commit(root, 'docs(repo): readme');
    git(root, 'merge', '-q', '--no-ff', '-m', 'Merge branch release', 'release');
    expect(
      git(root, 'log', '--diff-filter=D', '--format=%H', '--', '.changeset/*.md'),
    ).not.toContain(versionCommit);
    rmSync(path.join(root, 'changelog'), { recursive: true });

    const filled = harness(root);
    expect(await runReleaseNotesCli(['backfill'], filled.io)).toBe(0);
    const data = JSON.parse(read(root, 'changelog/releases.json')) as {
      runs: { packages: { name: string; version: string }[]; entries: { summary: string }[] }[];
    };
    expect(data.runs).toHaveLength(1);
    expect(data.runs[0]?.packages).toEqual([{ name: '@acme/cli', version: '0.2.0' }]);
    expect(data.runs[0]?.entries[0]?.summary).toBe('Add a lexer.');
  }, 60_000);

  test('fixed backfill honours --from', async () => {
    const root = repo({ shape: 'fixed', packages: { core: '@acme/core' } });
    for (const [file, bump] of [
      ['a', 'minor'],
      ['b', 'minor'],
    ] as const) {
      write(root, `.changeset/${file}.md`, `---\n'@acme/core': ${bump}\n---\n\nChange ${file}.\n`);
      commit(root, `feat(core): ${file}`);
      expect(await runReleaseNotesCli(['version'], harness(root).io)).toBe(0);
      commit(root, 'Version Packages');
    }
    rmSync(path.join(root, 'changelog'), { recursive: true });
    expect(await runReleaseNotesCli(['backfill', '--from', '0.3.0'], harness(root).io)).toBe(0);
    const data = JSON.parse(read(root, 'changelog/releases.json')) as {
      versions: { version: string }[];
    };
    expect(data.versions.map((v) => v.version)).toEqual(['0.3.0']);
  }, 60_000);
});

describe('arguments', () => {
  test('usage errors exit 2, help exits 0, a missing configuration exits 1', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'release-notes-args-'));
    dirs.push(root);
    const h = harness(root);
    expect(await runReleaseNotesCli([], h.io)).toBe(2);
    expect(await runReleaseNotesCli(['publish'], h.io)).toBe(2);
    expect(await runReleaseNotesCli(['render', '--out'], h.io)).toBe(2);
    expect(await runReleaseNotesCli(['check', '--nope'], h.io)).toBe(2);
    expect(await runReleaseNotesCli(['--help'], h.io)).toBe(0);
    expect(h.out[0]).toContain('harness release-notes version');
    const missing = harness(root);
    expect(await runReleaseNotesCli(['check', `--dir=${root}`], missing.io)).toBe(1);
    expect(missing.err).toEqual([
      'release-notes: no release notes configuration at .noctcore/release-notes.json',
    ]);
    const noData = harness(repo({ shape: 'independent', packages: { cli: '@acme/cli' } }));
    expect(await runReleaseNotesCli(['render'], noData.io)).toBe(1);
    expect(noData.err).toEqual(['release-notes: changelog/releases.json has no run yet']);
    expect(await runReleaseNotesCli(['release'], noData.io)).toBe(1);
  }, 30_000);
});
