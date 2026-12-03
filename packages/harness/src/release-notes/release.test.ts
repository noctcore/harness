import { describe, expect, test } from 'bun:test';

import {
  decideRecovery,
  existingReleaseProblem,
  parsePublishedPackages,
  releaseArgs,
  releaseTarget,
} from './release.js';
import { AUTH, HARNESS } from './test-configs.js';
import type { FixedReleaseData, IndependentReleaseData } from './types.js';

const FIXED: FixedReleaseData = {
  versions: [{ version: '0.13.0', date: '2026-12-03', entries: [] }],
  summarised: null,
};

const INDEPENDENT: IndependentReleaseData = {
  runs: [
    {
      id: '2026-12-03',
      date: '2026-12-03',
      packages: [
        { name: '@noctcore/harness', version: '0.10.0' },
        { name: '@noctcore/harness-mutation', version: '0.2.1' },
      ],
      entries: [],
    },
  ],
  summarised: null,
};

describe('parsePublishedPackages', () => {
  test("reads changesets/action's output and refuses anything else", () => {
    expect(parsePublishedPackages('[{"name":"a","version":"1.0.0"}]')).toEqual([
      { name: 'a', version: '1.0.0' },
    ]);
    expect(parsePublishedPackages('')).toBeNull();
    expect(parsePublishedPackages('{}')).toBeNull();
    expect(parsePublishedPackages('[1]')).toBeNull();
    expect(parsePublishedPackages('[{"name":"a"}]')).toBeNull();
  });
});

describe('releaseTarget', () => {
  test('fixed: v<version>, proved by the first package tag', () => {
    const result = releaseTarget({
      config: AUTH,
      data: FIXED,
      version: '0.13.0',
      published: [{ name: '@noctcore/auth-redis', version: '0.13.0' }],
    });
    expect(result).toMatchObject({
      ok: true,
      target: { tag: 'v0.13.0', packageTags: ['@noctcore/auth@0.13.0'], prerelease: false },
    });
  });

  test('fixed: refuses a publish of another version, an unknown package, or a version with no record', () => {
    expect(
      releaseTarget({
        config: AUTH,
        data: FIXED,
        version: '0.13.0',
        published: [{ name: '@noctcore/auth', version: '0.12.0' }],
      }),
    ).toEqual({
      ok: false,
      message: 'no package was published at 0.13.0',
    });
    expect(
      releaseTarget({
        config: AUTH,
        data: FIXED,
        version: '0.13.0',
        published: [{ name: 'other', version: '0.13.0' }],
      }).ok,
    ).toBe(false);
    expect(
      releaseTarget({ config: AUTH, data: FIXED, version: '0.14.0', published: null }),
    ).toEqual({
      ok: false,
      message: 'the release data has no entry for 0.14.0',
    });
  });

  test('independent: the newest run, which must be exactly what was published', () => {
    const ok = releaseTarget({
      config: HARNESS,
      data: INDEPENDENT,
      version: '',
      published: [...INDEPENDENT.runs[0]!.packages].reverse(),
    });
    expect(ok).toMatchObject({
      ok: true,
      target: {
        tag: '2026-12-03',
        packageTags: ['@noctcore/harness@0.10.0', '@noctcore/harness-mutation@0.2.1'],
        prerelease: false,
      },
    });
    const partial = releaseTarget({
      config: HARNESS,
      data: INDEPENDENT,
      version: '',
      published: [{ name: '@noctcore/harness', version: '0.10.0' }],
    });
    expect(partial.ok).toBe(false);
    expect(partial.ok ? '' : partial.message).toContain(
      'the newest run in the data, 2026-12-03, lists',
    );
    expect(
      releaseTarget({
        config: HARNESS,
        data: { runs: [], summarised: null },
        version: '',
        published: null,
      }).ok,
    ).toBe(false);
  });

  test('a release is a prerelease only when everything in it is one', () => {
    const rc = { ...FIXED, versions: [{ version: '1.0.0-rc.0', date: '2026-12-03', entries: [] }] };
    expect(
      releaseTarget({ config: AUTH, data: rc, version: '1.0.0-rc.0', published: null }),
    ).toMatchObject({ target: { prerelease: true } });
    const mixed: IndependentReleaseData = {
      runs: [
        {
          ...INDEPENDENT.runs[0]!,
          packages: [
            { name: '@noctcore/harness', version: '1.0.0-rc.0' },
            { name: '@noctcore/harness-mutation', version: '0.3.0' },
          ],
        },
      ],
      summarised: null,
    };
    expect(
      releaseTarget({ config: HARNESS, data: mixed, version: '', published: null }),
    ).toMatchObject({ target: { prerelease: false } });
  });
});

describe('releaseArgs', () => {
  test('a stable release becomes latest; a prerelease never does', () => {
    const base = { tag: '2026-12-03', commit: 'abc', notesFile: '/tmp/n.md' };
    expect(releaseArgs({ ...base, prerelease: false })).toEqual([
      'release',
      'create',
      '2026-12-03',
      '--target',
      'abc',
      '--title',
      '2026-12-03',
      '--notes-file',
      '/tmp/n.md',
      '--latest',
    ]);
    expect(releaseArgs({ ...base, prerelease: true }).slice(-2)).toEqual([
      '--prerelease',
      '--latest=false',
    ]);
  });
});

describe('decideRecovery', () => {
  const never = (): Promise<boolean | null> => Promise.reject(new Error('npm must not be asked'));
  const base = { name: '2026-12-03', tags: ['a@1.0.0', 'b@2.0.0'], explicit: false };

  test('every tag on one commit: create the release there', async () => {
    expect(await decideRecovery({ ...base, tagCommits: ['c1', 'c1'], onNpm: never })).toEqual({
      action: 'create',
      commit: 'c1',
    });
  });

  test('tags on different commits, or only some tags: fail', async () => {
    expect((await decideRecovery({ ...base, tagCommits: ['c1', 'c2'], onNpm: never })).action).toBe(
      'fail',
    );
    const partial = await decideRecovery({ ...base, tagCommits: ['c1', null], onNpm: never });
    expect(partial).toEqual({
      action: 'fail',
      message:
        '2026-12-03 is missing the tags b@2.0.0: the publish stopped part way, so the tags and the release need a person',
    });
  });

  test('no tag: a person asking fails; the automatic recovery asks npm', async () => {
    expect(
      (await decideRecovery({ ...base, tagCommits: [null, null], explicit: true, onNpm: never }))
        .action,
    ).toBe('fail');
    expect(
      await decideRecovery({
        ...base,
        tagCommits: [null, null],
        onNpm: () => Promise.resolve(false),
      }),
    ).toMatchObject({ action: 'noop' });
    expect(
      await decideRecovery({
        ...base,
        tagCommits: [null, null],
        onNpm: () => Promise.resolve(true),
      }),
    ).toMatchObject({
      action: 'fail',
      message: expect.stringContaining('is on npm but there is no tag') as unknown as string,
    });
    expect(
      await decideRecovery({
        ...base,
        tagCommits: [null, null],
        onNpm: () => Promise.resolve(null),
      }),
    ).toMatchObject({
      action: 'fail',
      message: expect.stringContaining('could not ask npm') as unknown as string,
    });
  });
});

describe('existingReleaseProblem', () => {
  const run = 'This run published `@acme/a` 0.2.0 and `@acme/b` 0.1.1.\n\n### New\n\n- x\n';
  const version =
    '> [!WARNING]\n> Early.\n\nEvery package is released at 0.2.0, and they are meant to be upgraded together: `@acme/a`.\n';

  test('passes a release with the tag as its title and the line of the same run or version', () => {
    expect(
      existingReleaseProblem(
        { name: '2026-12-02', body: `${run}edited by hand` },
        '2026-12-02',
        run,
      ),
    ).toBeNull();
    expect(
      existingReleaseProblem(
        { name: 'v0.2.0', body: version.replace(/\n/gu, '\r\n') },
        'v0.2.0',
        version,
      ),
    ).toBeNull();
  });

  test('names what differs: another run under the tag, another title, a missing body', () => {
    const other = 'This run published `@acme/a` 0.1.9.\n';
    expect(
      existingReleaseProblem({ name: '2026-12-02', body: other }, '2026-12-02', run),
    ).toContain('its body does not say "This run published `@acme/a` 0.2.0 and `@acme/b` 0.1.1."');
    expect(existingReleaseProblem({ name: 'Release', body: run }, '2026-12-02', run)).toBe(
      'its title is "Release", not "2026-12-02"',
    );
    expect(existingReleaseProblem({}, 'v0.2.0', version)).toContain('its title is ""');
    expect(existingReleaseProblem({ name: 'v0.2.0' }, 'v0.2.0', version)).toContain(
      'its body does not say',
    );
    expect(existingReleaseProblem({ name: 'v0.2.0', body: 'x' }, 'v0.2.0', 'no lead\n')).toBe(
      'the notes name no version or run to compare it with',
    );
  });
});
