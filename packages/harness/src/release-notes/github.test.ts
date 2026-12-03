import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, test } from 'bun:test';

import { type FetchInit, type FetchLike, githubApi, isRepoSlug, onNpm } from './github.js';
import { resolveOrigins } from './origins.js';

interface Call {
  readonly url: string;
  readonly init: FetchInit;
}

function fake(answer: (url: string, init: FetchInit) => { status: number; body?: unknown }): {
  fetch: FetchLike;
  calls: Call[];
} {
  const calls: Call[] = [];
  return {
    calls,
    fetch: (url, init) => {
      calls.push({ url, init });
      const { status, body } = answer(url, init);
      return Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) });
    },
  };
}

/**
 * A fetch that answers only when its signal aborts, as a hung server would.
 * A request sent without a timeout fails after two seconds with an error that
 * says so, instead of hanging the test run.
 */
const hanging: FetchLike = (_url, init) =>
  new Promise((_resolve, reject) => {
    const signal = init.signal as AbortSignal | undefined;
    const guard = setTimeout(() => reject(new Error('the request has no timeout')), 2_000);
    signal?.addEventListener('abort', () => {
      clearTimeout(guard);
      reject(signal.reason as Error);
    });
  });

describe('githubApi', () => {
  test('asks the commit pulls endpoint and GraphQL with the token, and reads merged PRs only', async () => {
    const { fetch, calls } = fake((url) => {
      if (url.endsWith('/pulls')) {
        return {
          status: 200,
          body: [
            { number: 3, merged_at: null },
            { number: 4, merged_at: '2026-01-01' },
          ],
        };
      }
      return {
        status: 200,
        body: {
          data: {
            repository: {
              pullRequest: { closingIssuesReferences: { nodes: [{ number: 9 }, { number: 2 }] } },
            },
          },
        },
      };
    });
    const api = githubApi({ token: 't0k', repo: 'noctcore/harness', fetch });
    expect(await api.pullForCommit('abc1234')).toBe(4);
    expect(await api.closingIssues(4)).toEqual([2, 9]);
    expect(calls.map((call) => call.url)).toEqual([
      'https://api.github.com/repos/noctcore/harness/commits/abc1234/pulls',
      'https://api.github.com/graphql',
    ]);
    for (const call of calls) {
      expect(call.init.headers['authorization']).toBe('Bearer t0k');
      expect(call.init.redirect).toBe('error');
      expect(call.url).not.toContain('t0k');
    }
    expect(JSON.parse(calls[1]?.init.body ?? '{}')).toMatchObject({
      variables: { owner: 'noctcore', name: 'harness', pr: 4 },
    });
  });

  test('a 404 is no answer, any other error status throws, and a release date is read by tag', async () => {
    const { fetch, calls } = fake((url) => {
      if (url.includes('/releases/tags/'))
        return { status: 200, body: { published_at: '2026-11-17T20:11:50Z' } };
      if (url.includes('deadbee')) return { status: 404 };
      return { status: 503 };
    });
    const api = githubApi({ token: 't', repo: 'noctcore/harness', fetch });
    expect(await api.pullForCommit('deadbee')).toBeNull();
    await expect(api.pullForCommit('abcdef0')).rejects.toThrow(/answered 503/u);
    await expect(api.closingIssues(1)).rejects.toThrow(/GraphQL answered 503/u);
    expect(await api.releaseDate('@noctcore/harness@0.4.0')).toBe('2026-11-17T20:11:50Z');
    expect(calls.at(-1)?.url).toBe(
      'https://api.github.com/repos/noctcore/harness/releases/tags/%40noctcore%2Fharness%400.4.0',
    );
  });

  test('refuses a repository or sha that would change the API path', async () => {
    expect(() => githubApi({ token: 't', repo: 'noctcore/..' })).toThrow(/not owner\/name/u);
    expect(isRepoSlug('a/b')).toBe(true);
    expect(isRepoSlug('a/b/c')).toBe(false);
    await expect(
      githubApi({ token: 't', repo: 'a/b', fetch: hanging }).pullForCommit('../x'),
    ).rejects.toThrow(/not a commit sha/u);
  });

  test('a REST call that never answers times out like a network error', async () => {
    const api = githubApi({ token: 't', repo: 'a/b', fetch: hanging, timeoutMs: 20 });
    await expect(api.pullForCommit('abc1234')).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  test('a GraphQL call that never answers times out, and the version step only warns (noctcore/auth#261)', async () => {
    const pulls = fake(() => ({ status: 200, body: [{ number: 7, merged_at: '2026-01-01' }] }));
    let graphql = 0;
    const fetch: FetchLike = (url, init) => {
      if (url.endsWith('/graphql')) {
        graphql += 1;
        return hanging(url, init);
      }
      return pulls.fetch(url, init);
    };
    const github = githubApi({ token: 't', repo: 'a/b', fetch, timeoutMs: 20 });
    const started = Date.now();
    await expect(github.closingIssues(7)).rejects.toMatchObject({ name: 'TimeoutError' });
    const warnings: string[] = [];
    const origins = await resolveOrigins(['one'], {
      addingCommit: () => 'abc1234',
      github,
      warn: (m) => warnings.push(m),
    });
    expect(origins).toEqual({ one: { pr: null, issues: [], commit: 'abc1234' } });
    // The batch times out first (one warning), then the per-commit lookup does too.
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('could not look up the PRs in one batch');
    expect(warnings[1]).toContain('could not look up the PR of one (abc1234)');
    expect(graphql).toBe(3);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe('originsForCommits (one GraphQL call for many commits)', () => {
  // Recorded from the real API for noctcore/harness: three merged PRs and a commit it does not know.
  const recorded = JSON.parse(
    readFileSync(
      path.resolve(
        import.meta.dirname,
        '..',
        '..',
        'fixtures',
        'release-notes',
        'github-commit-pulls.json',
      ),
      'utf8',
    ),
  ) as unknown;
  const SHAS = [
    '0ae04c916d99b0edd5d281d5d6e39e45955094c1',
    '8f2f305d843d8e8f534718e91bec9df6a023c64a',
    'ee94613be45e3304b5fc06ad34dc8ddee6c73dd4',
    '1111111111111111111111111111111111111111',
  ];

  test('answers every commit from one request, in the shape of the recorded response', async () => {
    const { fetch, calls } = fake(() => ({ status: 200, body: recorded }));
    const api = githubApi({ token: 't', repo: 'noctcore/harness', fetch });
    const found = await api.originsForCommits?.(SHAS);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://api.github.com/graphql');
    const sent = JSON.parse(calls[0]?.init.body ?? '{}') as { query: string };
    for (const [i, sha] of SHAS.entries())
      expect(sent.query).toContain(`c${i}:object(oid:"${sha}")`);
    expect(Object.fromEntries(found ?? [])).toEqual({
      [SHAS[0] ?? '']: { pr: 45, issues: [28, 29] },
      [SHAS[1] ?? '']: { pr: 44, issues: [35] },
      [SHAS[2] ?? '']: { pr: 43, issues: [31, 32] },
      [SHAS[3] ?? '']: { pr: null, issues: [] },
    });
  });

  test('skips an unmerged PR, never sends a non-hex sha and splits a long list', async () => {
    const { fetch, calls } = fake((_url, init) => {
      const query = (JSON.parse(init.body ?? '{}') as { query: string }).query;
      const aliases = [...query.matchAll(/(c\d+):object/gu)].map((m) => m[1] ?? '');
      return {
        status: 200,
        body: {
          data: {
            repository: Object.fromEntries(
              aliases.map((alias) => [
                alias,
                {
                  associatedPullRequests: {
                    nodes: [
                      { number: 1, mergedAt: null, closingIssuesReferences: { nodes: [] } },
                      { number: 2, mergedAt: '2026-01-01', closingIssuesReferences: { nodes: [] } },
                    ],
                  },
                },
              ]),
            ),
          },
        },
      };
    });
    const api = githubApi({ token: 't', repo: 'a/b', fetch });
    const many = Array.from({ length: 60 }, (_, i) => i.toString(16).padStart(40, '0'));
    const found = await api.originsForCommits?.([...many, 'x"){evil}']);
    expect(calls).toHaveLength(3);
    expect(calls.every((call) => !call.init.body?.includes('evil'))).toBe(true);
    expect(found?.get(many[59] ?? '')).toEqual({ pr: 2, issues: [] });
    expect(found?.get('x"){evil}')).toEqual({ pr: null, issues: [] });
  });

  test('fails on a partial response that carries errors, so no link is silently dropped', async () => {
    // Recorded shape of a partial answer: the repository is there, one commit came back null, and errors say why.
    const { fetch } = fake(() => ({
      status: 200,
      body: {
        data: {
          repository: {
            c0: { associatedPullRequests: { nodes: [] } },
            c1: null,
          },
        },
        errors: [
          { type: 'RATE_LIMITED', path: ['repository', 'c1'], message: 'secondary rate limit' },
        ],
      },
    }));
    const api = githubApi({ token: 't', repo: 'a/b', fetch });
    await expect(api.originsForCommits?.([SHAS[0] ?? '', SHAS[1] ?? ''])).rejects.toThrow(
      'secondary rate limit',
    );
  });

  test('fails on a GraphQL error so the caller can ask one commit at a time', async () => {
    const { fetch } = fake(() => ({
      status: 200,
      body: { data: null, errors: [{ message: 'rate limited' }] },
    }));
    const api = githubApi({ token: 't', repo: 'a/b', fetch });
    await expect(api.originsForCommits?.(SHAS)).rejects.toThrow('rate limited');
  });
});

describe('onNpm', () => {
  test('true, false on a 404, null on an error, a timeout or a bad name', async () => {
    const { fetch, calls } = fake((url) => ({
      status: url.endsWith('/1.0.0') ? 200 : url.endsWith('/2.0.0') ? 404 : 500,
    }));
    expect(await onNpm('@noctcore/harness', '1.0.0', { fetch })).toBe(true);
    expect(await onNpm('@noctcore/harness', '2.0.0', { fetch })).toBe(false);
    expect(await onNpm('@noctcore/harness', '3.0.0', { fetch })).toBeNull();
    expect(calls[0]?.url).toBe('https://registry.npmjs.org/@noctcore%2Fharness/1.0.0');
    expect(calls[0]?.init.redirect).toBe('error');
    // A hung registry gives up at the timeout, well before the fake's guard.
    const started = Date.now();
    expect(await onNpm('a', '1.0.0', { fetch: hanging, timeoutMs: 20 })).toBeNull();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(await onNpm('../x', '1.0.0', { fetch })).toBeNull();
    expect(calls).toHaveLength(3);
  });
});

describe('resolveOrigins with a batch lookup', () => {
  const never = (): never => {
    throw new Error('asked one commit at a time');
  };

  test('asks once for all commits and never per commit', async () => {
    let batches = 0;
    const origins = await resolveOrigins(['a', 'b', 'c'], {
      addingCommit: (id) => ({ a: 'c1', b: 'c2', c: 'c1' })[id] ?? null,
      github: {
        pullForCommit: never,
        closingIssues: never,
        releaseDate: () => Promise.resolve(null),
        originsForCommits: (shas) => {
          batches += 1;
          expect(shas).toEqual(['c1', 'c2']);
          return Promise.resolve(
            new Map([
              ['c1', { pr: 41, issues: [7] }],
              ['c2', { pr: null, issues: [] }],
            ]),
          );
        },
      },
      warn: never,
    });
    expect(batches).toBe(1);
    expect(origins).toEqual({
      a: { pr: 41, issues: [7], commit: 'c1' },
      b: { pr: null, issues: [], commit: 'c2' },
      c: { pr: 41, issues: [7], commit: 'c1' },
    });
  });

  test('falls back to one commit at a time, with a warning, when the batch fails', async () => {
    const warnings: string[] = [];
    const origins = await resolveOrigins(['a'], {
      addingCommit: () => 'c1',
      github: {
        pullForCommit: () => Promise.resolve(5),
        closingIssues: () => Promise.resolve([2]),
        releaseDate: () => Promise.resolve(null),
        originsForCommits: () => Promise.reject(new Error('rate limited')),
      },
      warn: (m) => warnings.push(m),
    });
    expect(origins).toEqual({ a: { pr: 5, issues: [2], commit: 'c1' } });
    expect(warnings).toEqual([
      'could not look up the PRs in one batch, asking one commit at a time: rate limited',
    ]);
  });
});

describe('resolveOrigins', () => {
  test('finds the PR of the adding commit and the issues it closes', async () => {
    const warnings: string[] = [];
    const origins = await resolveOrigins(['a', 'b', 'c'], {
      addingCommit: (id) => ({ a: 'c1', b: 'c2' })[id] ?? null,
      github: {
        pullForCommit: (sha) => Promise.resolve(sha === 'c1' ? 41 : null),
        closingIssues: (pr) => Promise.resolve(pr === 41 ? [7, 8] : []),
        releaseDate: () => Promise.resolve(null),
      },
      warn: (message) => warnings.push(message),
    });
    expect(origins).toEqual({
      a: { pr: 41, issues: [7, 8], commit: 'c1' },
      b: { pr: null, issues: [], commit: 'c2' },
      c: { pr: null, issues: [], commit: null },
    });
    expect(warnings).toEqual([]);
  });

  test('warns once with no token', async () => {
    const warnings: string[] = [];
    expect(
      await resolveOrigins(['a'], {
        addingCommit: () => 'c1',
        github: null,
        warn: (m) => warnings.push(m),
      }),
    ).toEqual({
      a: { pr: null, issues: [], commit: 'c1' },
    });
    expect(warnings).toEqual(['no GITHUB_TOKEN or GH_TOKEN: the notes will have no PR links']);
  });
});
