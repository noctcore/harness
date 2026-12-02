import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, test } from 'bun:test';

import { DEFAULT_CHANGELOG, DEFAULT_DATA, parseReleaseNotesConfig } from './config.js';
import {
  compareRunIds,
  emptyReleaseData,
  findRelease,
  nextRunId,
  parseReleaseData,
  upsertRun,
  upsertVersion,
} from './data.js';
import type { Entry, FixedReleaseData, IndependentReleaseData } from './types.js';
import { compareVersions, isBelowOne, isPrerelease, isVersion } from './versions.js';

const FIXTURES = path.resolve(import.meta.dirname, '..', '..', 'fixtures', 'release-notes');

const ENTRY: Entry = {
  kind: 'new',
  packages: ['a'],
  bump: 'minor',
  summary: 'Add a.',
  behaviourChange: null,
  actionNeeded: null,
  docs: null,
  body: '',
  pr: null,
  issues: [],
  commit: null,
};

describe('parseReleaseData', () => {
  test("reads auth's committed releases.json as the fixed shape, unchanged", () => {
    const raw: unknown = JSON.parse(
      readFileSync(path.join(FIXTURES, 'auth-releases.json'), 'utf8'),
    );
    const data = parseReleaseData(raw, 'fixed') as FixedReleaseData;
    expect(data.versions.map((v) => v.version)).toEqual([
      '0.12.0',
      '0.11.0',
      '0.10.0',
      '0.9.0',
      '0.8.0',
      '0.7.0',
      '0.6.0',
      '0.5.0',
    ]);
    expect(data.summarised?.from).toBe('0.2.0');
    expect(data).toEqual(raw as FixedReleaseData);
  });

  test('reads the independent shape', () => {
    const data = parseReleaseData(
      {
        runs: [
          {
            id: '2026-12-02.2',
            date: '2026-12-02',
            packages: [{ name: 'a', version: '1.0.0' }],
            entries: [ENTRY],
          },
          {
            id: '2026-12-02',
            date: '2026-12-02',
            packages: [{ name: 'a', version: '0.9.0' }],
            entries: [],
          },
        ],
        summarised: null,
      },
      'independent',
    ) as IndependentReleaseData;
    expect(data.runs.map((run) => run.id)).toEqual(['2026-12-02.2', '2026-12-02']);
  });

  const broken: [string, unknown, 'fixed' | 'independent', RegExp][] = [
    ['not an object', [], 'fixed', /JSON object/u],
    ['runs in a fixed file', { runs: [] }, 'fixed', /has "versions"/u],
    ['versions in an independent file', { versions: [] }, 'independent', /has "runs"/u],
    [
      'a bad version',
      { versions: [{ version: 'x', date: '2026-01-01', entries: [] }] },
      'fixed',
      /version/u,
    ],
    [
      'a bad date',
      { versions: [{ version: '1.0.0', date: '1 Jan', entries: [] }] },
      'fixed',
      /YYYY-MM-DD/u,
    ],
    [
      'oldest first',
      {
        versions: [
          { version: '1.0.0', date: '2026-01-01', entries: [] },
          { version: '1.1.0', date: '2026-01-02', entries: [] },
        ],
      },
      'fixed',
      /newest first/u,
    ],
    [
      'a version twice',
      {
        versions: [
          { version: '1.0.0', date: '2026-01-01', entries: [] },
          { version: '1.0.0', date: '2026-01-01', entries: [] },
        ],
      },
      'fixed',
      /twice/u,
    ],
    [
      'an unknown kind',
      {
        versions: [{ version: '1.0.0', date: '2026-01-01', entries: [{ ...ENTRY, kind: 'misc' }] }],
      },
      'fixed',
      /unknown kind/u,
    ],
    [
      'a two-line summary',
      {
        versions: [
          { version: '1.0.0', date: '2026-01-01', entries: [{ ...ENTRY, summary: 'a\nb' }] },
        ],
      },
      'fixed',
      /one line/u,
    ],
    [
      'a full docs URL',
      {
        versions: [
          { version: '1.0.0', date: '2026-01-01', entries: [{ ...ENTRY, docs: 'https://x' }] },
        ],
      },
      'fixed',
      /path under the site/u,
    ],
    [
      'a behaviour entry with nothing to read',
      {
        versions: [
          { version: '1.0.0', date: '2026-01-01', entries: [{ ...ENTRY, kind: 'behaviour' }] },
        ],
      },
      'fixed',
      /behaviour entry/u,
    ],
    [
      'a bad pr',
      { versions: [{ version: '1.0.0', date: '2026-01-01', entries: [{ ...ENTRY, pr: '4' }] }] },
      'fixed',
      /"pr"/u,
    ],
    [
      'bad issues',
      {
        versions: [
          { version: '1.0.0', date: '2026-01-01', entries: [{ ...ENTRY, issues: ['4'] }] },
        ],
      },
      'fixed',
      /"issues"/u,
    ],
    [
      'bad entries',
      { versions: [{ version: '1.0.0', date: '2026-01-01', entries: {} }] },
      'fixed',
      /"entries"/u,
    ],
    [
      'a bad summarised block',
      { versions: [], summarised: { from: '0.1.0' } },
      'fixed',
      /summarised/u,
    ],
    [
      'a bad run id',
      {
        runs: [
          {
            id: 'monday',
            date: '2026-01-01',
            packages: [{ name: 'a', version: '1.0.0' }],
            entries: [],
          },
        ],
      },
      'independent',
      /"id"/u,
    ],
    [
      'a run date that is not its id',
      {
        runs: [
          {
            id: '2026-01-02',
            date: '2026-01-01',
            packages: [{ name: 'a', version: '1.0.0' }],
            entries: [],
          },
        ],
      },
      'independent',
      /date of its id/u,
    ],
    [
      'a run with no packages',
      { runs: [{ id: '2026-01-01', date: '2026-01-01', packages: [], entries: [] }] },
      'independent',
      /"packages"/u,
    ],
    [
      'a run package with no version',
      {
        runs: [
          {
            id: '2026-01-01',
            date: '2026-01-01',
            packages: [{ name: 'a', version: 'x' }],
            entries: [],
          },
        ],
      },
      'independent',
      /valid version/u,
    ],
    [
      'runs oldest first',
      {
        runs: [
          {
            id: '2026-01-01',
            date: '2026-01-01',
            packages: [{ name: 'a', version: '1.0.0' }],
            entries: [],
          },
          {
            id: '2026-01-01.2',
            date: '2026-01-01',
            packages: [{ name: 'a', version: '1.0.1' }],
            entries: [],
          },
        ],
      },
      'independent',
      /newest first/u,
    ],
  ];
  for (const [name, raw, shape, message] of broken) {
    test(`refuses ${name}`, () => {
      expect(() => parseReleaseData(raw, shape)).toThrow(message);
    });
  }
});

describe('upserts and run ids', () => {
  test('nextRunId gives the date, then the next same-day suffix', () => {
    expect(nextRunId([], '2026-12-02')).toBe('2026-12-02');
    expect(nextRunId([{ id: '2026-12-02' }], '2026-12-02')).toBe('2026-12-02.2');
    expect(
      nextRunId([{ id: '2026-12-02' }, { id: '2026-12-02.9' }, { id: '2026-12-01' }], '2026-12-02'),
    ).toBe('2026-12-02.10');
    expect(nextRunId([{ id: '2026-12-01' }], '2026-12-02')).toBe('2026-12-02');
  });

  test('compareRunIds orders by date, then by suffix', () => {
    expect(compareRunIds('2026-12-02.10', '2026-12-02.9')).toBeGreaterThan(0);
    expect(compareRunIds('2026-12-02', '2026-12-02.2')).toBeLessThan(0);
    expect(compareRunIds('2026-12-03', '2026-12-02.2')).toBeGreaterThan(0);
    expect(() => compareRunIds('x', '2026-12-02')).toThrow(/not a run id/u);
  });

  test('upsertRun and upsertVersion replace by key and keep newest first', () => {
    const run = (id: string) => ({
      id,
      date: id.slice(0, 10),
      packages: [{ name: 'a', version: '1.0.0' }],
      entries: [],
    });
    let independent: IndependentReleaseData = { runs: [run('2026-12-01')], summarised: null };
    independent = upsertRun(independent, run('2026-12-02'));
    independent = upsertRun(independent, run('2026-12-01'));
    expect(independent.runs.map((r) => r.id)).toEqual(['2026-12-02', '2026-12-01']);
    let fixed: FixedReleaseData = { versions: [], summarised: null };
    fixed = upsertVersion(fixed, { version: '0.9.0', date: '2026-01-01', entries: [] });
    fixed = upsertVersion(fixed, { version: '0.10.0', date: '2026-01-02', entries: [] });
    expect(fixed.versions.map((v) => v.version)).toEqual(['0.10.0', '0.9.0']);
    expect(findRelease(fixed, 'v0.9.0')?.date).toBe('2026-01-01');
    expect(findRelease(independent, '2026-12-02')).toBeDefined();
    expect(emptyReleaseData('independent')).toEqual({ runs: [], summarised: null });
  });
});

describe('versions', () => {
  test('orders by semver, prereleases included', () => {
    const sorted = [
      '1.0.0',
      '1.0.0-rc.10',
      '1.0.0-rc.2',
      '0.9.0',
      '1.0.0-beta',
      '1.0.0-rc.2.1',
      '0.10.0',
    ].sort(compareVersions);
    expect(sorted).toEqual([
      '0.9.0',
      '0.10.0',
      '1.0.0-beta',
      '1.0.0-rc.2',
      '1.0.0-rc.2.1',
      '1.0.0-rc.10',
      '1.0.0',
    ]);
    expect(compareVersions('1.0.0-1', '1.0.0-a')).toBeLessThan(0);
    expect(compareVersions('1.0.0-a', '1.0.0-1')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0-b', '1.0.0-a')).toBeGreaterThan(0);
    expect(isPrerelease('1.0.0-rc.0')).toBe(true);
    expect(isBelowOne('0.9.9')).toBe(true);
    expect(isBelowOne('1.0.0-rc.0')).toBe(false);
    expect(isVersion('1.2')).toBe(false);
    expect(() => compareVersions('x', '1.0.0')).toThrow(/not a version/u);
  });
});

describe('parseReleaseNotesConfig', () => {
  const base = {
    repo: 'noctcore/harness',
    site: 'https://noctcore.github.io/harness/',
    shape: 'independent',
    packages: ['@noctcore/harness'],
  };

  test('fills in the defaults and trims the site', () => {
    expect(parseReleaseNotesConfig(base)).toEqual({
      repo: 'noctcore/harness',
      site: 'https://noctcore.github.io/harness',
      shape: 'independent',
      packages: ['@noctcore/harness'],
      label: '',
      preOneWarning: null,
      changelog: DEFAULT_CHANGELOG,
      data: DEFAULT_DATA,
    });
  });

  const broken: [string, unknown, RegExp][] = [
    ['not an object', 'x', /JSON object/u],
    ['an unknown key', { ...base, shap: 'fixed' }, /unknown key "shap"/u],
    ['a bad repo', { ...base, repo: 'noctcore' }, /"repo"/u],
    ['a dot repo segment', { ...base, repo: 'noctcore/..' }, /"repo"/u],
    ['an http site', { ...base, site: 'http://x' }, /"site"/u],
    ['a bad shape', { ...base, shape: 'linked' }, /"shape"/u],
    ['no packages', { ...base, packages: [] }, /"packages"/u],
    ['a package twice', { ...base, packages: ['a', 'a'] }, /twice/u],
    ['a bad label', { ...base, label: 3 }, /"label"/u],
    ['a bad warning', { ...base, preOneWarning: 3 }, /"preOneWarning"/u],
    ['a data path outside the repo', { ...base, data: '../x.json' }, /inside the repository/u],
    ['an empty changelog path', { ...base, changelog: '' }, /relative to the repository root/u],
  ];
  for (const [name, raw, message] of broken) {
    test(`refuses ${name}`, () => {
      expect(() => parseReleaseNotesConfig(raw)).toThrow(message);
    });
  }
});
