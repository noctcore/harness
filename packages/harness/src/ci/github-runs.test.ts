import { describe, expect, test } from 'bun:test';

import {
  DEFAULT_LOOKUP_TIMEOUT_MS,
  type FetchLike,
  GITHUB_API,
  type IRunsLookup,
  lastGreenPushSha,
  lookupProblem,
  runsUrl,
} from './github-runs.js';

const SHA = 'd'.repeat(40);
const TOKEN = 'ghs_secretTokenValue123';

function lookup(overrides: Partial<IRunsLookup> = {}): IRunsLookup {
  return { repo: 'acme/app', branch: 'main', workflow: 'ci.yml', token: TOKEN, ...overrides };
}

interface Call {
  url: string;
  init: Parameters<FetchLike>[1];
}

function answering(status: number, body: unknown, calls: Call[] = []): FetchLike {
  return (url, init) => {
    calls.push({ url, init });
    return Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      json: () => Promise.resolve(body),
    });
  };
}

describe('lookupProblem', () => {
  test('names every missing input, never a value', () => {
    expect(lookupProblem(lookup({ repo: '', branch: '', token: '' }))).toBe(
      'the repository, the branch, the token are not set',
    );
    expect(lookupProblem(lookup({ token: '' }))).toBe('the token is not set');
  });

  test('refuses a repository that is not owner/name and a workflow that is not a file name or id', () => {
    expect(lookupProblem(lookup({ repo: 'acme/app/../x' }))).toContain('is not owner/name');
    for (const repo of ['../..', 'acme/..', '../users', './x', 'acme/.']) {
      expect(lookupProblem(lookup({ repo }))).toContain('is not owner/name');
    }
    // A dot inside a name is fine: only a whole `.` or `..` segment resolves.
    expect(lookupProblem(lookup({ repo: 'acme/app.js' }))).toBeNull();
    expect(lookupProblem(lookup({ repo: '.github/..x' }))).toBeNull();
    expect(lookupProblem(lookup({ workflow: '../ci.yml' }))).toContain(
      'is not a workflow file name or id',
    );
    expect(lookupProblem(lookup({ workflow: 'ci' }))).toContain(
      'is not a workflow file name or id',
    );
    expect(lookupProblem(lookup({ workflow: '12345' }))).toBeNull();
    expect(lookupProblem(lookup({ workflow: 'build.yaml' }))).toBeNull();
  });
});

describe('runsUrl', () => {
  test('asks api.github.com for the latest successful push run, the branch as an encoded query value', () => {
    const url = new URL(runsUrl(lookup({ branch: 'feat/a&b=c' })));
    expect(url.origin).toBe(GITHUB_API);
    expect(url.pathname).toBe('/repos/acme/app/actions/workflows/ci.yml/runs');
    expect(url.searchParams.get('branch')).toBe('feat/a&b=c');
    expect(url.searchParams.get('event')).toBe('push');
    expect(url.searchParams.get('status')).toBe('success');
    expect(url.searchParams.get('per_page')).toBe('1');
  });
});

describe('lastGreenPushSha', () => {
  test('returns the head sha of the latest successful run, with the token in the header only', async () => {
    const calls: Call[] = [];
    const sha = await lastGreenPushSha(
      lookup(),
      answering(200, { workflow_runs: [{ head_sha: SHA }] }, calls),
    );
    expect(sha).toBe(SHA);
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.url.startsWith(`${GITHUB_API}/`)).toBe(true);
    expect(call?.url.includes(TOKEN)).toBe(false);
    expect(call?.init.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(call?.init.redirect).toBe('error');
    expect(call?.init.signal).toBeInstanceOf(AbortSignal);
  });

  test('returns null when the branch has no successful push run', async () => {
    expect(await lastGreenPushSha(lookup(), answering(200, { workflow_runs: [] }))).toBeNull();
  });

  test('throws on bad inputs without calling the API', async () => {
    const calls: Call[] = [];
    await expect(
      lastGreenPushSha(lookup({ token: '' }), answering(200, {}, calls)),
    ).rejects.toThrow('the token is not set');
    expect(calls).toHaveLength(0);
    for (const repo of ['../..', 'acme/..', '../users', './x']) {
      await expect(lastGreenPushSha(lookup({ repo }), answering(200, {}, calls))).rejects.toThrow(
        'is not owner/name',
      );
    }
    expect(calls).toHaveLength(0);
  });

  test('throws on an HTTP error, naming only the status', async () => {
    await expect(lastGreenPushSha(lookup(), answering(403, { message: 'nope' }))).rejects.toThrow(
      'HTTP 403 from the workflow runs API',
    );
  });

  test('throws when the network fails', async () => {
    const failing: FetchLike = () => Promise.reject(new Error('getaddrinfo ENOTFOUND'));
    await expect(lastGreenPushSha(lookup(), failing)).rejects.toThrow(
      'the workflow runs API could not be reached: getaddrinfo ENOTFOUND',
    );
    const odd: FetchLike = () => Promise.reject('plain string');
    await expect(lastGreenPushSha(lookup(), odd)).rejects.toThrow(
      'could not be reached: plain string',
    );
  });

  test('gives up after the timeout', async () => {
    let seen: AbortSignal | undefined;
    const hanging: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        seen = init.signal;
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
      });
    const started = Date.now();
    await expect(lastGreenPushSha(lookup({ timeoutMs: 30 }), hanging)).rejects.toThrow(
      'the workflow runs API did not answer within 30 ms',
    );
    expect(seen?.aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test('uses the default timeout when none is given', () => {
    expect(DEFAULT_LOOKUP_TIMEOUT_MS).toBe(15_000);
  });

  test('throws when the answer is not JSON or not a runs list', async () => {
    const notJson: FetchLike = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.reject(new SyntaxError('bad')),
      });
    await expect(lastGreenPushSha(lookup(), notJson)).rejects.toThrow('something that is not JSON');
    await expect(lastGreenPushSha(lookup(), answering(200, { runs: [] }))).rejects.toThrow(
      'no workflow_runs list',
    );
  });
});
