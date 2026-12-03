// Keeps the changelog page tied to what was published: every version of each
// package's CHANGELOG.md from the first release with changesets up (and the
// version in its package.json) must have its anchor, the earliest releases
// must be covered by the summarised block, and no anchor may appear twice. The
// same checks run on the built HTML in check-build.ts, and here too when a
// build is present.
import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildChangelogView,
  compareRunIds,
  compareVersions,
  isIndependent,
  publishedVersions,
  renderInline as renderInlineShared,
  type IndependentReleaseData,
} from '@noctcore/harness/release-notes';
import { capitalise, renderBlock, renderInline } from '../src/changelog/markdown';
import { changelog, releaseData } from '../src/changelog/releases';
import { changelogProblems, config, FIRST_IN_FULL, REPO, requiredIds } from './changelog-checks';

const SITE = join(import.meta.dir, '..');

function independentData(): IndependentReleaseData {
  if (!isIndependent(releaseData)) throw new Error('harness releases independently');

  return releaseData;
}

describe('the page holds every published version', () => {
  const ids = changelog.ids;

  it('reads the package changelogs', () => {
    expect(requiredIds()).toContain('harness-v0.4.0');
    expect(requiredIds()).toContain('harness-mutation-v0.1.0');
    expect(requiredIds()).not.toContain('harness-v0.3.0');
  });

  for (const id of requiredIds()) {
    it(`has #${id}`, () => {
      expect(ids).toContain(id);
    });
  }

  it('lists the runs newest first', () => {
    const shown = independentData().runs.map((run) => run.id);

    expect(shown).toEqual([...shown].sort((a, b) => compareRunIds(b, a)));
  });

  it('covers harness 0.1.0 to 0.3.0 in one summarised block', () => {
    const { summarised } = releaseData;
    const first = FIRST_IN_FULL['@noctcore/harness'] ?? '';

    expect(summarised?.from).toBe('0.1.0');
    expect(summarised?.to).toBe('0.3.0');
    expect(summarised?.text.trim()).not.toBe('');

    const earlier = (publishedVersions(REPO, config).get('@noctcore/harness') ?? []).filter(
      (v) => compareVersions(v, first) < 0,
    );

    expect(earlier.length).toBeGreaterThan(0);
    for (const version of earlier) {
      expect(compareVersions(version, summarised?.from ?? '99.0.0')).toBeGreaterThanOrEqual(0);
      expect(compareVersions(version, summarised?.to ?? '0.0.0')).toBeLessThanOrEqual(0);
    }
  });

  it('defines no anchor twice', () => {
    expect(changelogProblems(ids.map((id) => ` id="${id}"`).join(''))).toEqual([]);
  });

  it('fails when a published version is missing', () => {
    const data = independentData();
    const [newest, ...rest] = data.runs;
    const rebuilt = buildChangelogView({ ...data, runs: rest }, config);
    const html = rebuilt.ids.map((id) => ` id="${id}"`).join('');

    expect(newest).toBeDefined();
    const problems = changelogProblems(html);
    for (const { name, version } of newest?.packages ?? []) {
      expect(problems).toContain(`missing #${name.replace('@noctcore/', '')}-v${version}`);
    }
  });

  it('fails when an id appears twice', () => {
    expect(changelogProblems(' id="a" id="a"', [])).toEqual(['duplicate id "a"']);
  });

  const built = join(SITE, 'dist', 'changelog', 'index.html');

  it.skipIf(!existsSync(built))('has them all in the built HTML too', () => {
    expect(changelogProblems(readFileSync(built, 'utf8'))).toEqual([]);
  });
});

describe('the data', () => {
  it('names only the packages this repository releases', () => {
    const known = new Set(config.packages);

    for (const run of independentData().runs) {
      for (const pkg of run.packages) expect(known.has(pkg.name)).toBe(true);
      for (const entry of run.entries) for (const name of entry.packages) expect(known.has(name)).toBe(true);
    }
  });

  it('records every run with the versions it published', () => {
    expect(independentData().runs.every((run) => run.packages.length > 0)).toBe(true);
  });
});

describe('Markdown rendering', () => {
  it('escapes raw HTML instead of passing it through', () => {
    const html = renderBlock('hi <img src=x onerror=alert(1)> <script>alert(1)</script>');

    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script');
    expect(html).toContain('&lt;script&gt;');
  });

  it('drops a link target that is not http(s), mailto, a path or a fragment', () => {
    expect(renderInline('[x](javascript:alert(1))')).toBe('<a>x</a>');
    expect(renderInline('[x](//evil.example/)')).toBe('<a>x</a>');
    expect(renderInline('[x](https://example.com/a)')).toBe('<a href="https://example.com/a">x</a>');
    expect(renderInline('[x](/guides/ci-helpers/#why)')).toBe('<a href="/guides/ci-helpers/#why">x</a>');
  });

  it('keeps code, emphasis and lists and unwraps the paragraph of an inline line', () => {
    expect(renderInline('a `b` **c**')).toBe('a <code>b</code> <strong>c</strong>');
    expect(renderBlock('- a\n- b')).toContain('<li>b</li>');
  });

  it('turns headings and images into plain text or nothing', () => {
    const html = renderBlock('# Title\n\n![alt](https://example.com/x.png)');

    expect(html).not.toContain('<h1');
    expect(html).not.toContain('<img');
  });

  // The package's zero dependency renderInline is what a site without satteri
  // uses; on every summary of this repository's data and of the auth history
  // fixture it must agree with this one.
  it('agrees with the shared inline renderer on every summary', () => {
    const auth = JSON.parse(
      readFileSync(join(REPO, 'packages/harness/fixtures/release-notes/auth-releases.json'), 'utf8'),
    ) as { versions: { entries: { summary: string }[] }[] };
    const summaries = [
      ...independentData().runs.flatMap((run) => run.entries.map((entry) => entry.summary)),
      ...auth.versions.flatMap((version) => version.entries.map((entry) => entry.summary)),
    ];

    expect(summaries.length).toBeGreaterThan(90);
    for (const summary of summaries) expect(renderInlineShared(summary)).toBe(renderInline(summary));
  });

  // The same rule for quotes and bare URLs on the shapes a summary can take.
  it('agrees with the shared inline renderer on quotes and bare URLs', () => {
    const summaries = [
      'say "hi" and `say "hi"`',
      'see https://noctcore.github.io/jobs/.',
      'see https://a.dev/x?a=1&b=2, then (https://a.dev/p) and www.example.com/x!',
      'wiki https://a.dev/wiki/A_(b). and https://a.dev/x; and https://a.dev/y;;',
      '**https://a.dev/bold** and _https://a.dev/em_ and ~~https://a.dev/del~~',
      '[https://x.dev](https://x.dev) and [docs](https://x.dev/a_b)',
      '`https://x.dev` and <https://y.dev> and xhttps://z.dev and a"https://q.dev/a"b',
      'quoted "https://a.dev/q" and \'https://a.dev/s\'',
    ];
    for (const summary of summaries) expect(renderInlineShared(summary)).toBe(renderInline(summary));
  });
});

describe('capitalise', () => {
  it('capitalises a labelled paragraph that starts in lower case and leaves code alone', () => {
    expect(capitalise('the runner now fails')).toBe('The runner now fails');
    expect(capitalise('`harness ci` now runs')).toBe('`harness ci` now runs');
  });
});
