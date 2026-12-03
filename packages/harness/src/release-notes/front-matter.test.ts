/*
 * The front matter reader against changesets' own parser (`@changesets/parse`,
 * a dev dependency only): every case must give the same releases and text, or
 * both must refuse it.
 */
import { parseChangesetFile as changesetsParse } from '@changesets/parse';
import { describe, expect, test } from 'bun:test';

import { parseChangesetFile } from './front-matter.js';

function theirs(
  text: string,
): { releases: { name: string; type: string }[]; body: string } | 'refused' {
  try {
    const { releases, summary } = changesetsParse(text);
    return { releases: releases.map(({ name, type }) => ({ name, type })), body: summary };
  } catch {
    return 'refused';
  }
}

function ours(
  text: string,
): { releases: { name: string; type: string }[]; body: string } | 'refused' {
  try {
    const { releases, body } = parseChangesetFile(text);
    return { releases: releases.map(({ name, type }) => ({ name, type })), body };
  } catch {
    return 'refused';
  }
}

const ACCEPTED: Record<string, string> = {
  'unquoted name and bump': '---\nharness: minor\n---\n\nText.\n',
  'single quotes': "---\n'@noctcore/auth': 'patch'\n---\n\nText.\n",
  'double quotes': '---\n"@noctcore/auth": "major"\n---\n\nText.\n',
  'mixed quotes on one line': '---\n\'@noctcore/auth\': "minor"\n---\n\nText.\n',
  'a trailing comment after a quoted value':
    "---\n'@noctcore/auth': 'minor' # the core\n---\n\nText.\n",
  'a trailing comment after a plain value': '---\nharness: minor # the core\n---\n\nText.\n',
  'a comment line and blank lines': "---\n# packages\n\n'a': patch\n\n'b': minor\n---\n\nText.\n",
  CRLF: "---\r\n'@noctcore/auth': patch\r\n---\r\n\r\nFixed.\r\n",
  'CRLF with a comment': "---\r\n# c\r\n'a': patch\r\n---\r\nFixed.\r\n",
  'an empty changeset': '---\n---\n',
  'an empty changeset with text': '---\n---\n\nTests and tooling only.\n',
  'only comments': '---\n# nothing\n---\n\nText.\n',
  'escaped single quote in a name': "---\n'it''s': patch\n---\n\nT.\n",
  'escapes in a double-quoted name': '---\n"a\\u0062c": patch\n---\n\nT.\n',
  'a flow mapping': "---\n{ '@noctcore/auth': minor, b: patch }\n---\n\nT.\n",
  'an empty flow mapping': '---\n{}\n---\n\nT.\n',
  'a value on the next line': "---\n'a':\n  minor\n---\n\nT.\n",
  'leading whitespace before the front matter': "\n\n---\n'a': patch\n---\n\nT.\n",
  'none as the bump': "---\n'a': none\n---\n\nT.\n",
  'spaces before the colon': "---\n'a'  : patch\n---\n\nT.\n",
  'a tab after the colon': "---\n'a':\tpatch\n---\n\nT.\n",
  'text with a horizontal rule': "---\n'a': patch\n---\n\nOne.\n\n---\n\nTwo.\n",
  'a hash inside a quoted name': "---\n'a#b': patch\n---\n\nT.\n",
  'a tab before the colon': "---\n'a'\t: patch\n---\n\nT.\n",
  'a trailing tab': "---\n'a': patch\t\n---\n\nT.\n",
  'a tab before a comment': "---\n'a': patch\t# c\n---\n\nT.\n",
  'a tab inside a flow mapping': "---\n{\t'a': patch }\n---\n\nT.\n",
  'a value line indented by a space, then a tab': "---\n'a':\n \tpatch\n---\n\nT.\n",
};

const REFUSED: Record<string, string> = {
  // YAML refuses a tab where indentation is read.
  'a key line indented by a tab': "---\n\t'a': patch\n---\n\nT.\n",
  'a key line indented by a space, then a tab': "---\n \t'a': patch\n---\n\nT.\n",
  'a value line indented by a tab': "---\n'a':\n\tpatch\n---\n\nT.\n",
  // YAML reserves `@` at the start of a plain scalar, so a scoped name must be quoted.
  'an unquoted scoped name': '---\n@noctcore/auth: minor\n---\n\nText.\n',
  'no front matter': 'Just text.',
  'an empty file': '   \n',
  'an unknown bump': "---\n'@noctcore/auth': huge\n---\n",
  'a name given twice': "---\n'a': patch\n'a': minor\n---\n",
  'an empty name': "---\n'': patch\n---\n",
  'no bump': "---\n'a':\n---\n",
  'a null bump': "---\n'a': null\n---\n",
  'a number as the bump': "---\n'a': 1\n---\n",
  'a list': '---\n- a\n---\n',
  'an unclosed quote': "---\n'a: patch\n---\n",
  'text after a quoted value': "---\n'a': 'patch' more\n---\n",
  'a bump with a hash and no space': "---\n'a': patch#x\n---\n",
  'a nested mapping': "---\n'a':\n  b: patch\n---\n",
};

describe('front matter, as changesets reads it', () => {
  for (const [name, text] of Object.entries(ACCEPTED)) {
    test(`accepts ${name} like changesets`, () => {
      const expected = theirs(text);
      expect(expected).not.toBe('refused');
      expect(ours(text)).toEqual(expected);
    });
  }

  for (const [name, text] of Object.entries(REFUSED)) {
    test(`refuses ${name} like changesets`, () => {
      expect(theirs(text)).toBe('refused');
      expect(ours(text)).toBe('refused');
    });
  }

  test('names the problem in its message', () => {
    expect(() => parseChangesetFile("---\n'a': huge\n---\n")).toThrow(
      /invalid version type "huge" for package "a"/u,
    );
    expect(() => parseChangesetFile('text')).toThrow(/missing or invalid frontmatter/u);
    expect(() => parseChangesetFile("---\n'a': patch\n'a': minor\n---\n")).toThrow(/named twice/u);
    expect(() => parseChangesetFile("---\n\t'a': patch\n---\n")).toThrow(
      /a tab indents this line/u,
    );
  });
});

describe('front matter on hostile input', () => {
  test('stays fast on the inputs a backtracking pattern is slow on', () => {
    const started = Date.now();
    for (const text of [
      `---${' '.repeat(20_000)}`,
      `---${'---a'.repeat(5_000)}`,
      `---\n${'\n'.repeat(20_000)}x`,
    ]) {
      expect(() => parseChangesetFile(text)).toThrow(/frontmatter/u);
    }
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
