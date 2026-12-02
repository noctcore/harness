import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, test } from 'bun:test';

import { buildEntries } from './data.js';
import { parseChangesetFile } from './front-matter.js';
import {
  emptyVersionPointer,
  renderDependencyLine,
  renderPackageLine,
  renderRootChangelog,
  renderRunNotes,
  renderSections,
  renderVersionNotes,
  runPointer,
  versionPointer,
} from './render.js';
import { AUTH, HARNESS } from './test-configs.js';
import type { Entry, IndependentReleaseData, RunRecord } from './types.js';

const FIXTURES = path.resolve(import.meta.dirname, '..', '..', 'fixtures', 'release-notes');

function entry(overrides: Partial<Entry>): Entry {
  return {
    kind: 'fix',
    packages: ['@noctcore/harness'],
    bump: 'patch',
    summary: 'Fix a thing.',
    behaviourChange: null,
    actionNeeded: null,
    docs: null,
    body: '',
    pr: null,
    issues: [],
    commit: null,
    ...overrides,
  };
}

describe('the fixed shape', () => {
  test('renders the 0.12.0 release of auth byte for byte as its own tooling did', () => {
    const dir = path.join(FIXTURES, 'auth-0.12.0');
    const origins = JSON.parse(readFileSync(path.join(dir, 'origins.json'), 'utf8')) as Record<
      string,
      never
    >;
    const changesets = readdirSync(dir)
      .filter((file) => file.endsWith('.md'))
      .sort()
      .map((file) => ({
        id: file.slice(0, -3),
        ...parseChangesetFile(readFileSync(path.join(dir, file), 'utf8')),
      }));
    const record = {
      version: '0.12.0',
      date: '2026-12-02',
      entries: buildEntries(changesets, origins, { site: AUTH.site }),
    };
    expect(renderVersionNotes(record, AUTH)).toBe(
      readFileSync(path.join(FIXTURES, 'auth-0.12.0.release.md'), 'utf8'),
    );
  });

  test('no warning at 1.0.0 or for a 1.0.0 candidate, and none without a configured text', () => {
    const record = { version: '1.0.0-rc.0', date: '2026-12-02', entries: [] };
    expect(renderVersionNotes(record, AUTH)).not.toContain('[!WARNING]');
    expect(
      renderVersionNotes({ ...record, version: '0.3.0' }, { ...AUTH, preOneWarning: null }),
    ).not.toContain('[!WARNING]');
    expect(renderSections([], AUTH)).toBe('No changes in this release.');
  });

  test('the root changelog names the group and keeps the summarised block last', () => {
    const text = renderRootChangelog(
      {
        versions: [
          {
            version: '0.5.0',
            date: '2026-11-01',
            entries: [entry({ packages: ['@noctcore/auth'] })],
          },
        ],
        summarised: { from: '0.2.0', to: '0.4.0', text: 'Early days.' },
      },
      AUTH,
    );
    expect(text).toContain('Every `@noctcore/auth*` package shares one version');
    expect(text).toContain('> [!WARNING]');
    expect(text.trimEnd().endsWith('## 0.2.0 to 0.4.0\n\nEarly days.')).toBe(true);
    expect(text).toContain('<!-- Generated from changelog/releases.json by harness release-notes.');
  });

  test('pointers name the version release', () => {
    expect(versionPointer('0.13.0', AUTH)).toBe(
      'Release notes for every `@noctcore/auth*` package in 0.13.0, with the full text of each entry: [v0.13.0](https://github.com/noctcore/auth/releases/tag/v0.13.0).',
    );
    expect(emptyVersionPointer('0.13.0', { ...AUTH, label: '' })).toContain(
      'No changes of its own: every package is released together.',
    );
  });
});

const RUN: RunRecord = {
  id: '2026-12-02.2',
  date: '2026-12-02',
  packages: [
    { name: '@noctcore/harness', version: '0.10.0' },
    { name: '@noctcore/harness-mutation', version: '0.2.1' },
  ],
  entries: [
    entry({
      kind: 'behaviour',
      bump: 'minor',
      summary: 'Refuse a stale baseline.',
      behaviourChange: 'a baseline older than the build now fails.',
      docs: '/guides/baselines/',
      pr: 51,
      body: 'More detail.',
    }),
    entry({ kind: 'new', bump: 'minor', summary: 'Add `harness release-notes`.', pr: 52 }),
    entry({ packages: ['@noctcore/harness-mutation'], summary: 'Stop the tree on a signal.' }),
    entry({ kind: 'docs', packages: [], bump: null, summary: 'Document the ledger.' }),
  ],
};

describe('the independent shape', () => {
  test('renders one release per run with every package and version it published', () => {
    expect(renderRunNotes(RUN, HARNESS))
      .toBe(`This run published \`@noctcore/harness\` 0.10.0 and \`@noctcore/harness-mutation\` 0.2.1.

### Behaviour changes and actions needed

- \`@noctcore/harness\`: Refuse a stale baseline. ([#51](https://github.com/noctcore/harness/pull/51), [docs](https://noctcore.github.io/harness/guides/baselines/))

  **Behaviour change:** a baseline older than the build now fails.

  <details><summary>Details</summary>

  More detail.

  </details>

### New

- \`@noctcore/harness\`: Add \`harness release-notes\`. ([#52](https://github.com/noctcore/harness/pull/52))

### Fixes

- \`@noctcore/harness-mutation\`: Stop the tree on a signal.

### Docs

- Document the ledger.

The full history is on the [changelog page](https://noctcore.github.io/harness/changelog/) and in [CHANGELOG.md](https://github.com/noctcore/harness/blob/main/CHANGELOG.md).
`);
  });

  test('warns while a published version is below 1.0.0, when a text is configured', () => {
    const warned = { ...HARNESS, preOneWarning: 'Pre-1.0.\nRead the changes.' };
    expect(
      renderRunNotes(RUN, warned).startsWith('> [!WARNING]\n> Pre-1.0.\n> Read the changes.\n\n'),
    ).toBe(true);
    const stable = { ...RUN, packages: [{ name: '@noctcore/harness', version: '1.0.0' }] };
    expect(renderRunNotes(stable, warned)).not.toContain('[!WARNING]');
    expect(renderRunNotes({ ...RUN, packages: [RUN.packages[0]!] }, HARNESS)).toContain(
      'This run published `@noctcore/harness` 0.10.0.',
    );
  });

  test('the root changelog has one section per run and a warning from the newest versions', () => {
    const data: IndependentReleaseData = {
      runs: [
        RUN,
        {
          ...RUN,
          id: '2026-12-02',
          packages: [{ name: '@noctcore/harness', version: '1.0.0' }],
          entries: [],
        },
      ],
      summarised: null,
    };
    const text = renderRootChangelog(data, { ...HARNESS, preOneWarning: 'Pre-1.0.' });
    expect(text).toContain(
      '## 2026-12-02.2\n\nPublished `@noctcore/harness` 0.10.0 and `@noctcore/harness-mutation` 0.2.1.',
    );
    expect(text).toContain(
      '## 2026-12-02\n\nPublished `@noctcore/harness` 1.0.0.\n\nNo changes in this release.',
    );
    expect(text).toContain('> [!WARNING]');
    expect(text).toContain('Each section is one publish run');
  });

  test('the run pointer links the run release', () => {
    expect(runPointer('2026-12-02.2', HARNESS)).toContain(
      '[2026-12-02.2](https://github.com/noctcore/harness/releases/tag/2026-12-02.2)',
    );
  });
});

describe('package changelog lines', () => {
  const fields = {
    summary: 'Add x.',
    behaviourChange: 'y now z.',
    actionNeeded: 'rename q.',
    docs: '/guides/x/',
    body: 'Long text.',
  };

  test('a package line has the links and labels but not the full text', () => {
    expect(renderPackageLine(fields, HARNESS, { pr: 9 })).toBe(
      '\n\n- Add x. ([#9](https://github.com/noctcore/harness/pull/9), [docs](https://noctcore.github.io/harness/guides/x/))\n\n  **Behaviour change:** y now z.\n\n  **Action needed:** rename q.\n',
    );
    expect(
      renderPackageLine(
        { ...fields, behaviourChange: null, actionNeeded: null, docs: null },
        HARNESS,
      ),
    ).toBe('\n\n- Add x.\n');
  });

  test('dependency lines: none in a fixed group, listed for independent packages', () => {
    const deps = [{ name: '@noctcore/harness', newVersion: '0.10.0' }];
    expect(renderDependencyLine(deps, AUTH)).toBe('');
    expect(renderDependencyLine([], HARNESS)).toBe('');
    expect(renderDependencyLine(deps, HARNESS)).toBe(
      '\n\n- Updated dependencies: `@noctcore/harness@0.10.0`\n',
    );
  });
});
