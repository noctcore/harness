import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, test } from 'bun:test';

import { parseReleaseData } from './data.js';
import { capitalise, escapeHtml, escapeText, renderInline } from './markdown.js';
import {
  buildChangelogView,
  changelogVersions,
  formatDate,
  idsIn,
  packageVersionId,
  pageProblems,
  publishedVersions,
  requiredAnchors,
} from './site.js';
import { AUTH, HARNESS } from './test-configs.js';
import type { Entry, IndependentReleaseData } from './types.js';

const FIXTURES = path.resolve(import.meta.dirname, '..', '..', 'fixtures', 'release-notes');
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const ENTRY: Entry = {
  kind: 'behaviour',
  packages: ['@noctcore/harness'],
  bump: 'minor',
  summary: 'Refuse x.',
  behaviourChange: 'x now fails.',
  actionNeeded: null,
  docs: null,
  body: '',
  pr: null,
  issues: [],
  commit: null,
};

const RUNS: IndependentReleaseData = {
  runs: [
    {
      id: '2026-12-02.2',
      date: '2026-12-02',
      packages: [{ name: '@noctcore/harness', version: '0.10.0' }],
      entries: [
        ENTRY,
        { ...ENTRY, kind: 'fix', bump: 'patch', behaviourChange: null, summary: 'Fix y.' },
      ],
    },
    {
      id: '2026-12-02',
      date: '2026-12-02',
      packages: [
        { name: '@noctcore/harness', version: '0.9.0' },
        { name: '@noctcore/harness-mutation', version: '0.2.0' },
      ],
      entries: [],
    },
  ],
  summarised: { from: '0.1.0', to: '0.3.0', text: 'Early.' },
};

describe('buildChangelogView', () => {
  test("arranges auth's fixed data with version and upgrading anchors", () => {
    const raw: unknown = JSON.parse(
      readFileSync(path.join(FIXTURES, 'auth-releases.json'), 'utf8'),
    );
    const view = buildChangelogView(parseReleaseData(raw, 'fixed'), AUTH);
    expect(view.sections[0]).toMatchObject({
      title: '0.12.0',
      id: 'v0.12.0',
      upgradeId: 'upgrading-to-v0.12.0',
      previous: '0.11.0',
      packages: [],
    });
    expect(view.sections.at(-1)?.previous).toBe('0.4.0');
    expect(view.sections[0]?.groups.map((g) => g.title)).toEqual([
      'Behaviour changes and actions needed',
      'New',
    ]);
    expect(view.sections[0]?.upgrade).toHaveLength(2);
    expect(view.summarised?.id).toBe('v0.2.0-to-v0.4.0');
    expect(view.ids.slice(0, 3)).toEqual(['v0.12.0', 'upgrading-to-v0.12.0', 'v0.11.0']);
  });

  test('arranges runs with a package-version anchor for each package', () => {
    const view = buildChangelogView(RUNS, HARNESS);
    expect(view.sections[0]).toMatchObject({
      title: '2026-12-02.2',
      id: 'run-2026-12-02.2',
      upgradeId: 'upgrading-run-2026-12-02.2',
      packages: [{ name: '@noctcore/harness', version: '0.10.0', id: 'harness-v0.10.0' }],
    });
    expect(view.sections[0]?.upgrade.map((e) => e.summary)).toEqual(['Refuse x.']);
    expect(view.ids).toEqual([
      'run-2026-12-02.2',
      'harness-v0.10.0',
      'upgrading-run-2026-12-02.2',
      'run-2026-12-02',
      'harness-v0.9.0',
      'harness-mutation-v0.2.0',
      'upgrading-run-2026-12-02',
      'v0.1.0-to-v0.3.0',
    ]);
  });

  test('refuses a package that is not configured and an anchor used twice', () => {
    expect(() => buildChangelogView(RUNS, { ...HARNESS, packages: ['@noctcore/harness'] })).toThrow(
      /unknown package "@noctcore\/harness-mutation"/u,
    );
    const entryElsewhere = {
      ...RUNS,
      runs: [{ ...RUNS.runs[0]!, entries: [{ ...ENTRY, packages: ['@other/x'] }] }],
    };
    expect(() => buildChangelogView(entryElsewhere, HARNESS)).toThrow(/entry 1: unknown package/u);
    const twice = {
      ...RUNS,
      runs: [RUNS.runs[0]!, { ...RUNS.runs[0]!, id: '2026-12-01', date: '2026-12-01' }],
    };
    expect(() => buildChangelogView(twice, HARNESS)).toThrow(
      /duplicate changelog anchor "harness-v0.10.0"/u,
    );
  });
});

describe('the build check', () => {
  test('requires every published version, minus those before the first in full', () => {
    const published = new Map([
      ['@noctcore/harness', ['0.10.0', '0.9.0', '0.3.0']],
      ['@noctcore/harness-mutation', ['0.2.0']],
    ]);
    const required = requiredAnchors(published, HARNESS, { '@noctcore/harness': '0.4.0' });
    expect(required).toEqual(['harness-v0.10.0', 'harness-v0.9.0', 'harness-mutation-v0.2.0']);
    const ids = buildChangelogView(RUNS, HARNESS).ids;
    expect(pageProblems(ids, required)).toEqual([]);
    expect(pageProblems(ids, [...required, 'harness-v0.11.0'])).toEqual([
      'missing #harness-v0.11.0',
    ]);
    expect(pageProblems(['a', 'a'], [])).toEqual(['duplicate id "a"']);
    expect(
      requiredAnchors(new Map([['@noctcore/auth', ['0.12.0', '0.4.0']]]), AUTH, {
        '@noctcore/auth': '0.5.0',
      }),
    ).toEqual(['v0.12.0', 'upgrading-to-v0.12.0']);
    expect(packageVersionId('@a/b', '1.0.0')).toBe('b-v1.0.0');
  });

  test('reads published versions from the package changelogs and manifests', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'release-notes-site-'));
    dirs.push(root);
    const put = (file: string, text: string): void => {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), text);
    };
    put('package.json', JSON.stringify({ name: 'r', workspaces: ['packages/*'] }));
    put(
      'packages/h/package.json',
      JSON.stringify({ name: '@noctcore/harness', version: '0.11.0' }),
    );
    put('packages/h/CHANGELOG.md', '# h\n\n## 0.10.0\n\n- x\n\n## 0.9.0\n');
    put(
      'packages/m/package.json',
      JSON.stringify({ name: '@noctcore/harness-mutation', version: '0.1.0' }),
    );
    expect(publishedVersions(root, HARNESS)).toEqual(
      new Map([
        ['@noctcore/harness', ['0.11.0', '0.10.0', '0.9.0']],
        ['@noctcore/harness-mutation', ['0.1.0']],
      ]),
    );
    expect(changelogVersions('## 1.0.0-rc.1\n## Not one\n')).toEqual(['1.0.0-rc.1']);
    expect(idsIn('<h2 id="v1"></h2><div id="x"></div><p data-id="no">')).toEqual(['v1', 'x']);
    expect(formatDate('2026-12-02')).toBe('2 December 2026');
  });
});

describe('renderInline', () => {
  const cases: [string, string][] = [
    ['plain & <b>raw</b> "text"', 'plain &amp; &lt;b&gt;raw&lt;/b&gt; "text"'],
    ['use `say "hi"` now', 'use <code>say "hi"</code> now'],
    [
      'see https://noctcore.github.io/jobs/.',
      'see <a href="https://noctcore.github.io/jobs/">https://noctcore.github.io/jobs/</a>.',
    ],
    [
      'a https://a.dev/x?a=1&b=2, and (https://a.dev/p) ok',
      'a <a href="https://a.dev/x?a=1&amp;b=2">https://a.dev/x?a=1&amp;b=2</a>, and (<a href="https://a.dev/p">https://a.dev/p</a>) ok',
    ],
    [
      'https://a.dev/wiki/A_(b). www.example.com/x!',
      '<a href="https://a.dev/wiki/A_(b)">https://a.dev/wiki/A_(b)</a>. <a href="http://www.example.com/x">www.example.com/x</a>!',
    ],
    ['[https://x.dev](https://x.dev)', '<a href="https://x.dev">https://x.dev</a>'],
    ['`https://x.dev` and xhttps://y.dev', '<code>https://x.dev</code> and xhttps://y.dev'],
    ['use `a < b` here', 'use <code>a &lt; b</code> here'],
    ['``code with ` inside``', '<code>code with ` inside</code>'],
    ['` padded `', '<code>padded</code>'],
    ['an `unclosed span', 'an `unclosed span'],
    [
      '**strong** and *em* and _em_ and ~~gone~~',
      '<strong>strong</strong> and <em>em</em> and <em>em</em> and <del>gone</del>',
    ],
    ['snake_case_name stays', 'snake_case_name stays'],
    ['2 * 3 * 4', '2 * 3 * 4'],
    ['**`code` in bold**', '<strong><code>code</code> in bold</strong>'],
    ['`**not bold**`', '<code>**not bold**</code>'],
    [
      '[a link](https://example.com/x?a=1&b=2)',
      '<a href="https://example.com/x?a=1&amp;b=2">a link</a>',
    ],
    [
      '[docs](/guides/x/) and [frag](#a) and [mail](mailto:a@b.c)',
      '<a href="/guides/x/">docs</a> and <a href="#a">frag</a> and <a href="mailto:a@b.c">mail</a>',
    ],
    ['[bad](javascript:alert(1))', 'bad'],
    ['[protocol relative](//evil.example)', 'protocol relative'],
    ['[`code` link](https://x.dev "title")', '<a href="https://x.dev"><code>code</code> link</a>'],
    ['[not a link] here', '[not a link] here'],
    ['<https://example.com>', '<a href="https://example.com">https://example.com</a>'],
    ['escaped \\*star\\* and \\`tick\\`', 'escaped *star* and `tick`'],
  ];
  for (const [source, html] of cases) {
    test(`renders ${JSON.stringify(source)}`, () => {
      expect(renderInline(source)).toBe(html);
    });
  }

  test('capitalise and escapeHtml', () => {
    expect(capitalise('the hooks')).toBe('The hooks');
    expect(capitalise('`code` first')).toBe('`code` first');
    expect(escapeHtml('<a href="x">&')).toBe('&lt;a href=&quot;x&quot;&gt;&amp;');
    expect(escapeText('<a href="x">&')).toBe('&lt;a href="x"&gt;&amp;');
  });
});

describe('renderInline on hostile input', () => {
  test('stays fast on an unclosed link destination full of spaces', () => {
    const started = Date.now();
    expect(renderInline(`[a](${' '.repeat(20_000)}`)).toContain('[a](');
    expect(renderInline(`[a](b${' '.repeat(20_000)}"`)).toContain('[a](b');
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test('reads a destination with one level of parentheses, a pointy one and a title', () => {
    expect(renderInline('[a](https://x.dev/a_(b)_c)')).toBe(
      '<a href="https://x.dev/a_(b)_c">a</a>',
    );
    expect(renderInline('[a](<https://x.dev/a b>)')).toBe('<a href="https://x.dev/a b">a</a>');
    expect(renderInline('[a](https://x.dev/ "t")')).toBe('<a href="https://x.dev/">a</a>');
    expect(renderInline("[a](https://x.dev/ 't')")).toBe('<a href="https://x.dev/">a</a>');
    expect(renderInline('[a](https://x.dev/ (t))')).toBe('<a href="https://x.dev/">a</a>');
  });
});
