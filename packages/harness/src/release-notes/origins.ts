/*
 * Where each changeset came from: the commit that added it, the pull request
 * that merged that commit and the issues the pull request closes, so the notes
 * link the PR and the data records the issues.
 *
 * The GitHub part is the `GitHubApi` interface, so this module makes no
 * network call (the `harness release-notes` command's own bundle holds the
 * real one). A lookup that fails is reported through `warn` and leaves the
 * fields empty: a missing link must not stop a Version Packages PR, and the
 * owner sees the gap in its diff.
 */
import type { Origin } from './types.js';

export interface GitHubApi {
  /** The merged pull request that brought a commit to the default branch, if any. */
  pullForCommit(sha: string): Promise<number | null>;
  /** The issues a pull request closes when it merges. */
  closingIssues(pr: number): Promise<number[]>;
  /** When the release with this tag was published (ISO 8601), if it exists. */
  releaseDate(tag: string): Promise<string | null>;
}

export interface OriginDeps {
  /** The commit that added the changeset, or null when git does not know it. */
  readonly addingCommit: (id: string) => string | null;
  /** Null when there is no token: every PR is left empty, with one warning. */
  readonly github: GitHubApi | null;
  readonly warn: (message: string) => void;
}

/** Looks up the origin of every changeset id, in order. Never throws for a failed lookup. */
export async function resolveOrigins(
  ids: readonly string[],
  deps: OriginDeps,
): Promise<Record<string, Origin>> {
  const origins: Record<string, Origin> = {};
  if (deps.github === null && ids.length > 0) {
    deps.warn('no GITHUB_TOKEN or GH_TOKEN: the notes will have no PR links');
  }
  for (const id of ids) {
    const commit = deps.addingCommit(id);
    let pr: number | null = null;
    let issues: number[] = [];
    if (commit !== null && deps.github !== null) {
      try {
        pr = await deps.github.pullForCommit(commit);
        issues = pr === null ? [] : await deps.github.closingIssues(pr);
      } catch (error) {
        deps.warn(
          `could not look up the PR of ${id} (${commit}): ${error instanceof Error ? error.message : String(error)}`,
        );
        pr = null;
        issues = [];
      }
    }
    origins[id] = { pr, issues, commit };
  }
  return origins;
}
