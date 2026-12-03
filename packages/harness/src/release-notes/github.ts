/*
 * The network calls of `harness release-notes`, and the only ones: the GitHub
 * REST and GraphQL lookups behind `GitHubApi` (a changeset's PR, the issues it
 * closes, a release's date) and the npm registry question a recovery run asks.
 *
 * Only the command's own bundle (`release-notes-cli.ts`) imports this file,
 * and `cli.ts` loads that bundle on demand, so the runner, the changelog
 * function changesets loads and every library subpath stay free of network
 * code (`cli.node.test.ts` scans the built files for it).
 *
 * Every request has a timeout and refuses redirects, so it can only reach the
 * host it names. The token goes in the authorization header only, never in a
 * URL or a message.
 */
import type { GitHubApi } from './origins.js';

export const GITHUB_API = 'https://api.github.com';
export const NPM_REGISTRY = 'https://registry.npmjs.org';
/** How long one request may take before it fails like a network error. */
export const DEFAULT_TIMEOUT_MS = 15_000;

export interface FetchInit {
  readonly method: 'GET' | 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly redirect: 'error';
  readonly signal: AbortSignal;
}

/** The subset of the WHATWG `fetch` these calls use, so tests hand in a fake. */
export type FetchLike = (
  url: string,
  init: FetchInit,
) => Promise<{ readonly ok: boolean; readonly status: number; json(): Promise<unknown> }>;

const COMMIT_SHA = /^[0-9a-f]{7,64}$/u;
/** Commits per GraphQL query: each asks for up to 5 PRs with up to 50 issues, far under the node limit. */
const BATCH_SIZE = 25;
const COMMIT_PULLS =
  'associatedPullRequests(first:5){nodes{number mergedAt closingIssuesReferences(first:50){nodes{number}}}}';

interface CommitPulls {
  associatedPullRequests?: {
    nodes?: Array<{
      number: number;
      mergedAt: string | null;
      closingIssuesReferences?: { nodes?: Array<{ number: number }> };
    }>;
  };
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

/** Whether a repository slug is safe to put in an API path: owner/name with no `.` or `..` segment. */
export function isRepoSlug(repo: string): boolean {
  return REPO.test(repo) && !repo.split('/').some((part) => /^\.{1,2}$/u.test(part));
}

/** The GitHub calls, with native fetch unless a fake is given. */
export function githubApi(options: {
  readonly token: string;
  readonly repo: string;
  readonly fetch?: FetchLike;
  readonly timeoutMs?: number;
}): GitHubApi {
  if (!isRepoSlug(options.repo))
    throw new Error(`the repository ${JSON.stringify(options.repo)} is not owner/name`);
  const fetchFn: FetchLike = options.fetch ?? (fetch as unknown as FetchLike);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const [owner = '', name = ''] = options.repo.split('/');
  const headers = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${options.token}`,
    'x-github-api-version': '2022-11-28',
  };

  async function get(path: string): Promise<unknown> {
    const response = await fetchFn(`${GITHUB_API}${path}`, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`GET ${path} answered ${response.status}`);
    return response.json();
  }

  async function graphql(query: string, variables: Record<string, unknown>): Promise<unknown> {
    const response = await fetchFn(`${GITHUB_API}/graphql`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ query, variables }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`GraphQL answered ${response.status}`);
    return response.json();
  }

  return {
    async pullForCommit(sha) {
      if (!/^[0-9a-f]{7,64}$/u.test(sha)) throw new Error(`not a commit sha: ${sha}`);
      const pulls = (await get(`/repos/${options.repo}/commits/${sha}/pulls`)) as Array<{
        number: number;
        merged_at: string | null;
      }> | null;
      return pulls?.find((pull) => pull.merged_at !== null)?.number ?? null;
    },

    async closingIssues(pr) {
      const query =
        'query($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){pullRequest(number:$pr){closingIssuesReferences(first:50){nodes{number}}}}}';
      const result = (await graphql(query, { owner, name, pr })) as {
        data?: {
          repository?: {
            pullRequest?: { closingIssuesReferences?: { nodes?: Array<{ number: number }> } };
          };
        };
      };
      const nodes = result.data?.repository?.pullRequest?.closingIssuesReferences?.nodes ?? [];
      return nodes.map((node) => node.number).sort((a, b) => a - b);
    },

    async originsForCommits(shas) {
      const found = new Map<string, { pr: number | null; issues: number[] }>();
      const valid = shas.filter((sha) => COMMIT_SHA.test(sha));
      for (const sha of shas) if (!COMMIT_SHA.test(sha)) found.set(sha, { pr: null, issues: [] });
      for (let start = 0; start < valid.length; start += BATCH_SIZE) {
        const chunk = valid.slice(start, start + BATCH_SIZE);
        // The shas are hex (checked above), so they are safe inside the query text.
        const fields = chunk
          .map((sha, i) => `c${i}:object(oid:"${sha}"){...on Commit{${COMMIT_PULLS}}}`)
          .join(' ');
        const result = (await graphql(
          `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${fields}}}`,
          { owner, name },
        )) as {
          errors?: Array<{ message?: string }>;
          data?: { repository?: Record<string, CommitPulls | null> | null };
        };
        // Any error, even beside partial data, means some commit may be missing: fail so the
        // caller asks one commit at a time instead of recording "no PR".
        if (result.errors !== undefined && result.errors.length > 0) {
          throw new Error(result.errors[0]?.message ?? 'GraphQL answered with errors');
        }
        const repository = result.data?.repository;
        if (repository === undefined || repository === null) {
          throw new Error('GraphQL answered without a repository');
        }
        chunk.forEach((sha, i) => {
          const pulls = repository[`c${i}`]?.associatedPullRequests?.nodes ?? [];
          const merged = pulls.find((pull) => pull.mergedAt !== null);
          found.set(sha, {
            pr: merged?.number ?? null,
            issues: (merged?.closingIssuesReferences?.nodes ?? [])
              .map((node) => node.number)
              .sort((a, b) => a - b),
          });
        });
      }
      return found;
    },

    async releaseDate(tag) {
      const release = (await get(
        `/repos/${options.repo}/releases/tags/${encodeURIComponent(tag)}`,
      )) as {
        published_at: string | null;
      } | null;
      return release?.published_at ?? null;
    },
  };
}

/**
 * Whether a package is on npm at a version: true, false on a 404, null when
 * the registry cannot be asked (an error status, a timeout, no network).
 */
export async function onNpm(
  name: string,
  version: string,
  options: { readonly fetch?: FetchLike; readonly timeoutMs?: number } = {},
): Promise<boolean | null> {
  const fetchFn: FetchLike = options.fetch ?? (fetch as unknown as FetchLike);
  if (!/^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/u.test(name) || !/^[\w.+-]+$/u.test(version))
    return null;
  try {
    // The registry takes a scoped name with its slash escaped: `@scope%2Fname`.
    const response = await fetchFn(`${NPM_REGISTRY}/${name.replaceAll('/', '%2F')}/${version}`, {
      method: 'GET',
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    if (response.status === 404) return false;
    return response.ok ? true : null;
  } catch {
    return null;
  }
}
