import { describe, expect, test } from 'bun:test';

import {
  buildEntry,
  changesetProblems,
  classify,
  firstSentence,
  highestBump,
  parseEntryBody,
  sortEntries,
  splitParagraphs,
} from './entries.js';
import type { Entry } from './types.js';

const SITE = 'https://noctcore.github.io/harness';
const strict = (body: string): readonly string[] =>
  parseEntryBody(body, { strict: true, site: SITE }).problems;

describe('splitParagraphs and firstSentence', () => {
  test('keeps a fenced block with blank lines in one paragraph', () => {
    expect(splitParagraphs('One.\n\n```ts\na();\n\nb();\n```\n\nTwo.')).toEqual([
      'One.',
      '```ts\na();\n\nb();\n```',
      'Two.',
    ]);
  });

  test('a longer fence closes only on a run at least as long', () => {
    expect(splitParagraphs('````\n```\n\nx\n````\n\nAfter.')).toHaveLength(2);
  });

  test('stops at a sentence end outside code spans and skips abbreviations', () => {
    expect(firstSentence('Use `a.b()` now, e.g. here. Then more.')).toBe(
      'Use `a.b()` now, e.g. here.',
    );
    expect(firstSentence('No stop at all')).toBe('No stop at all');
    expect(firstSentence('Ends here.')).toBe('Ends here.');
    expect(firstSentence('Version 1.2 ships. Next')).toBe('Version 1.2 ships.');
  });
});

describe('parseEntryBody, strict', () => {
  test('reads every labelled paragraph and keeps the rest as the body', () => {
    const { fields, problems } = parseEntryBody(
      'Summary line.\n\nBehaviour change: old ones go.\n\nAction needed: rotate.\n\nDocs: /guides/x/\n\nDetail one.\n\nDetail two.',
      { strict: true, site: SITE },
    );
    expect(problems).toEqual([]);
    expect(fields).toEqual({
      summary: 'Summary line.',
      behaviourChange: 'old ones go.',
      actionNeeded: 'rotate.',
      docs: '/guides/x/',
      body: 'Detail one.\n\nDetail two.',
    });
  });

  test('accepts a Docs link to the live site and stores only its path', () => {
    expect(
      parseEntryBody(`S.\n\nDocs: ${SITE}/guides/x/#a`, { strict: true, site: SITE }).fields.docs,
    ).toBe('/guides/x/#a');
  });

  test('refuses a Docs value that is not a site path, and a label given twice', () => {
    expect(strict('S.\n\nDocs: https://example.com/x')).toHaveLength(1);
    expect(strict('S.\n\nDocs: /a/\n\nDocs: /b/')).toEqual(['"Docs:" appears twice']);
    expect(strict('S.\n\nBehaviour change: a.\n\nBehaviour change: b.')).toEqual([
      '"Behaviour change:" appears twice',
    ]);
  });

  test('wants a one-line summary first', () => {
    expect(strict('A summary\nover two lines.')).toHaveLength(1);
    expect(strict(`${'x'.repeat(201)}`)).toHaveLength(1);
    expect(strict('Behaviour change: first.\n\nThe summary comes second.')).toEqual([
      'the summary must come first, before any labeled paragraph',
    ]);
    expect(strict('Behaviour change: only a label.')).toContain('no summary paragraph');
  });

  const mislabelled = [
    'Behaviour change:\nthe text on the next line.',
    'Behaviour change:old cookies are refused.',
    'behaviour change: old cookies are refused.',
    'Behaviour  change: two spaces.',
    'BEHAVIOUR CHANGE: shouting.',
    'Breaking Change: old cookies are refused.',
    'Behavior change: old cookies are refused.',
    'action needed: rotate the secret.',
    'Docs : /guides/x/',
    '**Behaviour change:** bold.',
    'Note: something.',
    'Heads Up: something.',
    // noctcore/auth#261: a period, a dash, italics or leading spaces.
    'Behaviour change. Old cookies are refused.',
    'Behaviour change - old cookies are refused.',
    'Behaviour change -- old cookies are refused.',
    'Action needed — rotate the secret.',
    'Action needed – rotate the secret.',
    '*Action needed:* rotate the secret.',
    '_Action needed:_ rotate the secret.',
    '*Action needed*: rotate the secret.',
    ' Behaviour change: one leading space.',
    '   Action needed: three leading spaces.',
    '__Behaviour change__: underscores.',
    'Docs. /guides/x/',
  ];
  for (const paragraph of mislabelled) {
    test(`flags ${JSON.stringify(paragraph)}`, () => {
      expect(strict(`A one-line summary.\n\n${paragraph}`)).toHaveLength(1);
    });
  }

  const prose = [
    'A body paragraph: with a colon later.',
    'https://example.com/ explains it.',
    'Fixed. Then the rest of the story.',
    'Docs-only change, nothing to release.',
    'Behaviour of the runner is unchanged in this release.',
    '- a list item: with a colon.',
  ];
  for (const paragraph of prose) {
    test(`does not take ${JSON.stringify(paragraph)} for a label`, () => {
      expect(strict(`Summary.\n\n${paragraph}`)).toEqual([]);
    });
  }

  test('CRLF reads like LF', () => {
    const { fields, problems } = parseEntryBody(
      'Summary line.\r\n\r\nBehaviour change: old ones go.\r\n\r\nDetail one\r\ncontinues.\r\n',
      { strict: true },
    );
    expect(problems).toEqual([]);
    expect(fields.behaviourChange).toBe('old ones go.');
    expect(fields.body).toBe('Detail one\ncontinues.');
  });
});

describe('parseEntryBody, history', () => {
  test('a long first paragraph gives its first sentence and stays in the body', () => {
    const { fields } = parseEntryBody('Adds a thing. It also does more\nover lines.\n\nSecond.');
    expect(fields.summary).toBe('Adds a thing.');
    expect(fields.body).toBe('Adds a thing. It also does more\nover lines.\n\nSecond.');
  });

  test('files every spelling of a behaviour change as one, the #261 shapes included', () => {
    for (const lead of [
      'Behaviour change:\nnext line.',
      'behaviour change:old.',
      'Breaking Change: x.',
      'Behavior change: x.',
      '**Behaviour change.** x.',
      'Behaviour change. x.',
      'Behaviour change - x.',
      ' *Behaviour change:* x.',
    ]) {
      const entry = buildEntry({
        releases: [{ name: 'a', type: 'minor' }],
        body: `Summary.\n\n${lead}`,
      });
      expect({ lead, kind: entry?.kind }).toEqual({ lead, kind: 'behaviour' });
      expect(entry?.behaviourChange).not.toBeNull();
    }
    expect(parseEntryBody('S.\n\nUpgrade note: run the migration.').fields.actionNeeded).toBe(
      'run the migration.',
    );
  });
});

describe('grouping', () => {
  test('highestBump and classify follow the rules', () => {
    expect(
      highestBump([
        { name: 'a', type: 'patch' },
        { name: 'b', type: 'minor' },
      ]),
    ).toBe('minor');
    expect(highestBump([{ name: 'a', type: 'none' }])).toBeNull();
    const base = { packages: ['a'], behaviourChange: null, actionNeeded: null };
    expect(classify({ ...base, bump: 'major' })).toBe('behaviour');
    expect(classify({ ...base, bump: 'minor' })).toBe('new');
    expect(classify({ ...base, bump: 'patch' })).toBe('fix');
    expect(classify({ ...base, packages: [], bump: null })).toBe('docs');
    expect(classify({ ...base, bump: 'patch', actionNeeded: 'x' })).toBe('behaviour');
  });

  test('buildEntry skips an empty changeset with no text and keeps origins', () => {
    expect(buildEntry({ releases: [], body: '' })).toBeNull();
    const entry = buildEntry(
      {
        releases: [
          { name: 'b', type: 'patch' },
          { name: 'a', type: 'patch' },
          { name: 'c', type: 'none' },
        ],
        body: 'Fix.',
      },
      { pr: 4, issues: [2], commit: 'abc' },
    );
    expect(entry).toMatchObject({
      kind: 'fix',
      packages: ['a', 'b'],
      bump: 'patch',
      pr: 4,
      issues: [2],
      commit: 'abc',
    });
  });

  test('sortEntries keeps section order and input order within a section', () => {
    const entry = (kind: Entry['kind'], summary: string): Entry =>
      ({ kind, summary }) as unknown as Entry;
    const sorted = sortEntries([
      entry('fix', 'f1'),
      entry('new', 'n1'),
      entry('behaviour', 'b1'),
      entry('fix', 'f2'),
    ]);
    expect(sorted.map((e) => e.summary)).toEqual(['b1', 'n1', 'f1', 'f2']);
  });
});

describe('changesetProblems', () => {
  const options = { packages: ['@noctcore/harness', '@noctcore/harness-mutation'], site: SITE };

  test('refuses a package this repository does not release (noctcore/auth#261)', () => {
    expect(
      changesetProblems(
        { releases: [{ name: '@noctcore/harnes', type: 'patch' }], body: 'Fix.' },
        options,
      ),
    ).toEqual([
      'names "@noctcore/harnes", which is not a package this repository releases (@noctcore/harness, @noctcore/harness-mutation)',
    ]);
  });

  test('refuses a changeset that names a package and says nothing', () => {
    expect(
      changesetProblems(
        { releases: [{ name: '@noctcore/harness', type: 'patch' }], body: '' },
        options,
      ),
    ).toEqual(['names packages but has no text']);
  });

  test('passes a well-formed changeset and an empty one', () => {
    expect(
      changesetProblems(
        { releases: [{ name: '@noctcore/harness', type: 'minor' }], body: 'Add x.' },
        options,
      ),
    ).toEqual([]);
    expect(changesetProblems({ releases: [], body: '' }, options)).toEqual([]);
  });
});
