import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { afterAll, afterEach, describe, expect, test } from 'bun:test';

import {
  getDependencyReleaseLine,
  getReleaseLine,
  resetChangelogCache,
} from './changesets-changelog.js';

const dirs: string[] = [];
const start = process.cwd();

afterEach(() => {
  process.chdir(start);
  delete process.env['RELEASE_NOTES_META'];
  resetChangelogCache();
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function repo(shape: 'fixed' | 'independent', configFile = '.noctcore/release-notes.json'): string {
  const root = mkdtempSync(path.join(tmpdir(), 'release-notes-changelog-'));
  dirs.push(root);
  mkdirSync(path.dirname(path.join(root, configFile)), { recursive: true });
  writeFileSync(
    path.join(root, configFile),
    JSON.stringify({
      repo: 'acme/tools',
      site: 'https://acme.dev/tools',
      shape,
      packages: ['@acme/a', '@acme/b'],
    }),
  );
  return root;
}

describe('the changelog functions changesets loads', () => {
  test('render the entry with the PR from the version step, and no dependency lines in a fixed group', async () => {
    const root = repo('fixed');
    process.chdir(root);
    const meta = path.join(root, 'origins.json');
    writeFileSync(meta, JSON.stringify({ one: { pr: 12, issues: [], commit: 'abc' } }));
    process.env['RELEASE_NOTES_META'] = meta;
    const summary =
      'Add x.\n\nBehaviour change: y now fails.\n\nDocs: https://acme.dev/tools/guides/x/\n\nLong text.';
    expect(await getReleaseLine({ id: 'one', summary }, 'minor', null)).toBe(
      '\n\n- Add x. ([#12](https://github.com/acme/tools/pull/12), [docs](https://acme.dev/tools/guides/x/))\n\n  **Behaviour change:** y now fails.\n',
    );
    expect(await getReleaseLine({ id: 'unknown', summary: 'Fix.' })).toBe('\n\n- Fix.\n');
    expect(
      await getDependencyReleaseLine([], [{ name: '@acme/a', newVersion: '0.2.0' }], undefined),
    ).toBe('');
  });

  test('an independent package lists its updated dependencies; a config path comes from the options', async () => {
    const root = repo('independent', 'release/notes.json');
    process.chdir(root);
    const options = { config: 'release/notes.json' };
    expect(
      await getDependencyReleaseLine([], [{ name: '@acme/a', newVersion: '0.2.0' }], options),
    ).toBe('\n\n- Updated dependencies: `@acme/a@0.2.0`\n');
    expect(await getReleaseLine({ id: 'x', summary: 'Fix.' }, 'patch', options)).toBe(
      '\n\n- Fix.\n',
    );
  });

  test('a repository with no configuration fails loudly', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'release-notes-changelog-none-'));
    dirs.push(root);
    process.chdir(root);
    expect(() => getReleaseLine({ id: 'x', summary: 'Fix.' })).toThrow(
      /no release notes configuration/u,
    );
  });
});
