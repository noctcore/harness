import { headShaOfLatestRun } from './affected-base.js';

/*
 * The one network call in the package: the head sha of the last successful
 * push run of a workflow on a branch, from the GitHub REST API.
 *
 * Only the `harness ci` entry (`ci-cli.ts`) imports this file, and that entry
 * is its own bundle, loaded on demand: `check`, `lint-meta`, `catalog` and
 * every library subpath stay free of network code (`cli.node.test.ts` scans
 * the built files for it).
 *
 * The token goes in the `authorization` header only, never in the URL, an
 * error message or a log line. Redirects are refused, so the request can only
 * reach api.github.com, and the call gives up after `timeoutMs`.
 */

/** The only host the lookup talks to. */
export const GITHUB_API = 'https://api.github.com';

/** How long the lookup waits before it gives up, when no timeout is given. */
export const DEFAULT_LOOKUP_TIMEOUT_MS = 15_000;

/** The subset of the WHATWG `fetch` the lookup uses, so a test can hand in a fake. */
export type FetchLike = (
  url: string,
  init: {
    readonly method: 'GET';
    readonly headers: Readonly<Record<string, string>>;
    readonly redirect: 'error';
    readonly signal: AbortSignal;
  },
) => Promise<{ readonly ok: boolean; readonly status: number; json(): Promise<unknown> }>;

export interface IRunsLookup {
  /** `owner/name`, such as `GITHUB_REPOSITORY`. */
  readonly repo: string;
  /** The branch the push ran on, such as `GITHUB_REF_NAME`. */
  readonly branch: string;
  /** The workflow file name (`ci.yml`) or its numeric id. */
  readonly workflow: string;
  /** A token that can read Actions data (`actions: read`). Never logged. */
  readonly token: string;
  readonly timeoutMs?: number;
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
/** A path segment the URL parser would resolve instead of sending: `.` and `..`. */
const DOT_SEGMENT = /^\.{1,2}$/u;
const WORKFLOW = /^(?:[A-Za-z0-9_.-]+\.ya?ml|[0-9]+)$/u;

/** Why a lookup cannot be made from these inputs, or null when it can. Names fields, never values of the token. */
export function lookupProblem(lookup: IRunsLookup): string | null {
  const missing = [
    lookup.repo === '' ? 'the repository' : '',
    lookup.branch === '' ? 'the branch' : '',
    lookup.token === '' ? 'the token' : '',
  ].filter((name) => name !== '');
  if (missing.length > 0) {
    return `${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set`;
  }
  // `../users` or `acme/..` would resolve to another API path and send the token there.
  if (!REPO.test(lookup.repo) || lookup.repo.split('/').some((part) => DOT_SEGMENT.test(part))) {
    return `the repository ${JSON.stringify(lookup.repo)} is not owner/name`;
  }
  if (!WORKFLOW.test(lookup.workflow)) {
    return `the workflow ${JSON.stringify(lookup.workflow)} is not a workflow file name or id`;
  }
  return null;
}

/** The request URL. The branch is a query value and the workflow a checked path segment. */
export function runsUrl(lookup: Pick<IRunsLookup, 'repo' | 'branch' | 'workflow'>): string {
  const query = new URLSearchParams({
    branch: lookup.branch,
    event: 'push',
    status: 'success',
    per_page: '1',
  });
  return `${GITHUB_API}/repos/${lookup.repo}/actions/workflows/${encodeURIComponent(lookup.workflow)}/runs?${query.toString()}`;
}

/**
 * The head sha of the last successful push run, or null when there is none.
 * Throws on bad inputs, an HTTP error, a timeout or a response of the wrong
 * shape; `chooseBase` reads any throw as "run everything".
 */
export async function lastGreenPushSha(
  lookup: IRunsLookup,
  fetchFn: FetchLike,
): Promise<string | null> {
  const problem = lookupProblem(lookup);
  if (problem !== null) throw new Error(problem);
  const timeoutMs = lookup.timeoutMs ?? DEFAULT_LOOKUP_TIMEOUT_MS;
  let response: Awaited<ReturnType<FetchLike>>;
  try {
    response = await fetchFn(runsUrl(lookup), {
      method: 'GET',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${lookup.token}`,
        'x-github-api-version': '2022-11-28',
        'user-agent': 'noctcore-harness-ci',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const name = (error as { name?: unknown } | null)?.name;
    if (name === 'TimeoutError') {
      throw new Error(`the workflow runs API did not answer within ${String(timeoutMs)} ms`, {
        cause: error,
      });
    }
    // A network error's message names the host at most; the token is in a header it never echoes.
    throw new Error(
      `the workflow runs API could not be reached: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (!response.ok) {
    throw new Error(`HTTP ${String(response.status)} from the workflow runs API`);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error('the workflow runs API answered with something that is not JSON');
  }
  return headShaOfLatestRun(body);
}
