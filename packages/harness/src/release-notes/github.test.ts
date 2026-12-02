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
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('could not look up the PR of one (abc1234)');
    expect(graphql).toBe(2);
    expect(Date.now() - started).toBeLessThan(5_000);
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
