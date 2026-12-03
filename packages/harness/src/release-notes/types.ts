/*
 * The release notes data model: what a changeset becomes, and the two shapes of
 * `changelog/releases.json`, the one file the GitHub release, the root
 * CHANGELOG.md and the docs changelog page are all rendered from.
 */

/** The section an entry is filed under. */
export type Kind = 'behaviour' | 'new' | 'fix' | 'docs';

/** A changeset's bump for one package. `none` releases nothing. */
export type Bump = 'major' | 'minor' | 'patch';

/** One package a changeset names in its front matter. */
export interface ChangesetRelease {
  readonly name: string;
  readonly type: Bump | 'none';
}

/** A changeset file read into its front matter and its text. */
export interface Changeset {
  readonly releases: readonly ChangesetRelease[];
  /** The text after the front matter, trimmed. */
  readonly body: string;
}

/** A changeset with the id changesets gives it: its file name without `.md` (`pre/<name>` in pre mode). */
export interface PendingChangeset extends Changeset {
  readonly id: string;
}

/** The labelled parts of a changeset body. */
export interface EntryFields {
  /** One line, Markdown inline only. */
  readonly summary: string;
  readonly behaviourChange: string | null;
  readonly actionNeeded: string | null;
  /** A path under the docs site, starting with `/`, or null. */
  readonly docs: string | null;
  /** The remaining paragraphs, or an empty string. */
  readonly body: string;
}

/** Where a changeset came from: the commit that added it, its pull request and the issues that closes. */
export interface Origin {
  readonly pr: number | null;
  readonly issues: readonly number[];
  readonly commit: string | null;
}

/** One entry of a release: a changeset as readers see it. */
export interface Entry extends EntryFields {
  readonly kind: Kind;
  /** The packages the changeset releases, sorted; empty for a docs entry. */
  readonly packages: readonly string[];
  /** The highest bump among them, or null for a docs entry. */
  readonly bump: Bump | null;
  readonly pr: number | null;
  readonly issues: readonly number[];
  readonly commit: string | null;
}

/** The earliest releases, summed up in one block instead of a section each. */
export interface Summarised {
  readonly from: string;
  readonly to: string;
  /** Markdown. */
  readonly text: string;
}

/** `fixed` shape: one version shared by every package of the group. */
export interface VersionRecord {
  readonly version: string;
  /** `YYYY-MM-DD`, UTC. */
  readonly date: string;
  readonly entries: readonly Entry[];
}

/**
 * `fixed` shape of `releases.json`: one record per version, newest first, and
 * one GitHub release `v<version>` per version.
 */
export interface FixedReleaseData {
  readonly versions: readonly VersionRecord[];
  readonly summarised: Summarised | null;
}

/** A package and the version one publish run released it at. */
export interface PublishedPackage {
  readonly name: string;
  readonly version: string;
}

/** `independent` shape: one publish run, which may release several packages at their own versions. */
export interface RunRecord {
  /**
   * The run's name and its GitHub release tag: the date of the version step
   * (UTC), with `.2`, `.3` and so on for a later run the same day
   * (`2026-12-02`, `2026-12-02.2`). It is fixed when the version step runs, so
   * the Version Packages PR shows the id that will be released; a merge on a
   * later day keeps it.
   */
  readonly id: string;
  /** `YYYY-MM-DD` (UTC): the day of the version step, not of the publish. */
  readonly date: string;
  /** Every package the run publishes, in the configured order. */
  readonly packages: readonly PublishedPackage[];
  readonly entries: readonly Entry[];
}

/**
 * `independent` shape of `releases.json`: one record per publish run, newest
 * first, and one GitHub release per run, named and tagged by its id.
 */
export interface IndependentReleaseData {
  readonly runs: readonly RunRecord[];
  readonly summarised: Summarised | null;
}

export type ReleaseData = FixedReleaseData | IndependentReleaseData;

/** How a repository releases: one shared version, or a version per package. */
export type ReleaseShape = 'fixed' | 'independent';

/**
 * The committed configuration, `.noctcore/release-notes.json`, as read and
 * checked by `parseReleaseNotesConfig`.
 */
export interface ReleaseNotesConfig {
  /** `owner/name` on GitHub. */
  readonly repo: string;
  /** The docs site, without a trailing slash: `Docs:` paths and the changelog page link resolve against it. */
  readonly site: string;
  readonly shape: ReleaseShape;
  /**
   * Every published package, in the order the notes list them. In the `fixed`
   * shape the first one is the package whose version and per-package tag the
   * release step reads.
   */
  readonly packages: readonly string[];
  /**
   * How the text names the packages, as in "every <label> package"
   * (`` `@noctcore/auth*` ``). Empty by default, which reads "every package".
   */
  readonly label: string;
  /** A warning shown on a release, and atop the root CHANGELOG, while the version is below 1.0.0. */
  readonly preOneWarning: string | null;
  /** The root changelog, relative to the repository root. */
  readonly changelog: string;
  /** The data file, relative to the repository root. */
  readonly data: string;
}
