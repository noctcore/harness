import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, test } from 'bun:test';

import {
  isPublished,
  type Manifest,
  parseTags,
  planRelease,
  releaseTag,
  runCommand,
  type Runner,
} from './release-plan.js';

const manifest: Manifest = { name: '@noctcore/harness-mutation', version: '0.2.0' };
const notFound = { status: 1, stdout: '', stderr: 'npm error code E404' };

function runner(result: { status: number | null; stdout: string; stderr: string }): Runner {
  return () => result;
}

const quiet = (): void => {};

describe('release plan', () => {
  test('npm showing the version counts as published without asking git', () => {
    const run = runner({ status: 0, stdout: '0.2.0\n', stderr: '' });

    expect(
      isPublished(manifest, run, () => {
        throw new Error('git must not be asked');
      }),
    ).toBe(true);
  });

  test('exit 0 with other output is an error, not a publish', () => {
    const run = runner({ status: 0, stdout: '0.1.0\n', stderr: '' });

    expect(() => isPublished(manifest, run, () => new Set())).toThrow('returned');
  });

  test('E404 with the per-package tag counts as published and prints a note', () => {
    const lines: string[] = [];
    const tags = new Set(['@noctcore/harness-mutation@0.2.0']);

    expect(
      isPublished(
        manifest,
        runner(notFound),
        () => tags,
        (line) => lines.push(line),
      ),
    ).toBe(true);

    expect(lines[0]).toContain('tag @noctcore/harness-mutation@0.2.0 exists');
  });

  test('E404 with only the combined v tag is still unpublished', () => {
    expect(isPublished(manifest, runner(notFound), () => new Set(['v0.2.0']), quiet)).toBe(false);
  });

  test('E404 with no tag for this version is unpublished', () => {
    const tags = new Set(['@noctcore/harness-mutation@0.1.0', 'v0.1.0']);

    expect(isPublished(manifest, runner(notFound), () => tags, quiet)).toBe(false);
  });

  test('other npm failures fail the run', () => {
    const run = runner({ status: 1, stdout: '', stderr: 'npm error code ENOTFOUND' });

    expect(() => isPublished(manifest, run, () => new Set())).toThrow('npm view failed');
  });

  test('a hostile name or version never reaches a command', () => {
    const run: Runner = () => {
      throw new Error('no command may run');
    };

    const none = (): Set<string> => new Set();

    expect(() => isPublished({ name: '@a/b; rm -rf', version: '1.0.0' }, run, none)).toThrow(
      'unexpected package name',
    );

    expect(() => isPublished({ name: '@a/b', version: '1.0.0 && x' }, run, none)).toThrow(
      'unexpected package name',
    );
  });

  test('parseTags reads ls-remote output and folds peeled lines', () => {
    const output = [
      'abc\trefs/tags/v0.2.0',
      'def\trefs/tags/@noctcore/harness@0.2.0',
      'def\trefs/tags/@noctcore/harness@0.2.0^{}',
      'ghi\trefs/heads/main',
    ].join('\n');

    expect([...parseTags(output)].sort()).toEqual(['@noctcore/harness@0.2.0', 'v0.2.0']);
  });

  test('the release tag is the per-package shape the workflow pushes', () => {
    expect(releaseTag(manifest)).toBe('@noctcore/harness-mutation@0.2.0');
  });
});

describe('runCommand', () => {
  const refused: readonly (readonly [string, string[]])[] = [
    ['a spec with a shell word in it', ['view', '@noctcore/harness@1.0.0 & calc', 'version']],
    ['a spec that is not a package version', ['view', 'left-pad', 'version']],
    ['another npm command', ['publish', '@noctcore/harness@1.0.0', 'version']],
    ['an extra argument', ['view', '@noctcore/harness@1.0.0', 'version', '--json']],
    ['another field', ['view', '@noctcore/harness@1.0.0', 'scripts']],
  ];

  for (const [what, args] of refused)
    test(`refuses npm with ${what}`, () => {
      expect(() => runCommand('npm', args)).toThrow(/refusing to run npm/u);
    });
});

const trees: string[] = [];

afterEach(() => {
  for (const tree of trees.splice(0)) rmSync(tree, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'release-plan-'));
  trees.push(dir);

  return dir;
}

/** A repo with the given files under `.changeset` and package manifests. */
function tree(changesets: string[], manifests: Manifest[], preMode?: 'pre' | 'exit'): string {
  const root = scratch();
  mkdirSync(join(root, '.changeset'));
  mkdirSync(join(root, 'packages'));

  for (const file of ['README.md', 'config.json', ...changesets]) {
    mkdirSync(dirname(join(root, '.changeset', file)), { recursive: true });
    writeFileSync(join(root, '.changeset', file), '');
  }

  if (preMode)
    writeFileSync(join(root, '.changeset', 'pre.json'), JSON.stringify({ mode: preMode }));

  manifests.forEach((entry, index) => {
    mkdirSync(join(root, 'packages', `p${index}`));
    writeFileSync(join(root, 'packages', `p${index}`, 'package.json'), JSON.stringify(entry));
  });

  return root;
}

const harness: Manifest = { name: '@noctcore/harness', version: '0.12.0' };
const mutation: Manifest = { name: '@noctcore/harness-mutation', version: '0.2.0' };

describe('planRelease', () => {
  /** npm has exactly the specs in `onNpm`; origin has no tags. Calls are recorded. */
  function registry(onNpm: string[]): { run: Runner; calls: string[] } {
    const calls: string[] = [];
    const run: Runner = (command, args) => {
      calls.push([command, ...args].join(' '));

      if (command === 'git') return { status: 0, stdout: '', stderr: '' };

      const spec = args[1] ?? '';

      return onNpm.includes(spec)
        ? { status: 0, stdout: `${spec.slice(spec.lastIndexOf('@') + 1)}\n`, stderr: '' }
        : notFound;
    };

    return { run, calls };
  }

  test('pending changesets take the Version Packages path and ask nobody', () => {
    const { run, calls } = registry([]);
    const root = tree(['quiet-owls-sing.md'], [harness]);

    expect(planRelease(root, run, quiet)).toEqual({ changesets: true, unpublished: false });
    expect(calls).toEqual([]);
  });

  test('no changesets and one version npm does not have is unpublished', () => {
    const { run } = registry(['@noctcore/harness@0.12.0']);
    const lines: string[] = [];
    const plan = planRelease(tree([], [harness, mutation]), run, (line) => lines.push(line));

    expect(plan).toEqual({ changesets: false, unpublished: true });
    expect(lines).toEqual(['not on npm yet: @noctcore/harness-mutation@0.2.0']);
  });

  test('no changesets and every version on npm is nothing to do', () => {
    const { run } = registry(['@noctcore/harness@0.12.0', '@noctcore/harness-mutation@0.2.0']);
    const plan = planRelease(tree([], [harness, mutation]), run, quiet);

    expect(plan).toEqual({ changesets: false, unpublished: false });
  });

  test('a private package is never asked for', () => {
    const { run, calls } = registry(['@noctcore/harness@0.12.0']);
    const hidden: Manifest = { name: '@noctcore/internal', version: '0.0.0', private: true };

    expect(planRelease(tree([], [harness, hidden]), run, quiet)).toEqual({
      changesets: false,
      unpublished: false,
    });

    expect(calls).toEqual(['npm view @noctcore/harness@0.12.0 version']);
  });
});

describe('which files are pending changesets', () => {
  const published = runner({ status: 0, stdout: '0.12.0\n', stderr: '' });

  function pending(files: string[], preMode?: 'pre' | 'exit'): boolean {
    return planRelease(tree(files, [harness], preMode), published, quiet).changesets;
  }

  for (const file of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'readme.md', '.hidden.md'])
    test(`${file} is not a changeset`, () => {
      expect(pending([file])).toBe(false);
      expect(pending([`pre/${file}`], 'exit')).toBe(false);
    });

  test('after pre exit the consumed changesets count', () => {
    expect(pending(['pre/quiet-owls-sing.md'], 'exit')).toBe(true);
  });

  test('in pre mode the consumed changesets do not count and new ones do', () => {
    expect(pending(['pre/quiet-owls-sing.md'], 'pre')).toBe(false);
    expect(pending(['pre/quiet-owls-sing.md', 'loud-cats-nap.md'], 'pre')).toBe(true);
  });

  test('a consumed changeset left without pre.json counts, as the action counts it', () => {
    expect(pending(['pre/quiet-owls-sing.md'])).toBe(true);
  });
});
