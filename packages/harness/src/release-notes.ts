/*
 * `@noctcore/harness/release-notes`: release notes from changesets as a
 * library. The entry format and its check, the two shapes of the data file
 * (`fixed`: one version per release; `independent`: one publish run per
 * release), the renderers of the GitHub release body and the root changelog,
 * the release step's decisions, and the docs changelog page's model, inline
 * Markdown renderer and build check. `harness release-notes` is the command
 * over it.
 *
 * No network call: the GitHub lookups take a `GitHubApi` the caller provides,
 * and the command's own bundle holds the real one. The file readers (`read*`,
 * `load*`, `write*`, `publishedVersions`) use `node:fs`; everything else is
 * pure.
 */
export {
  DEFAULT_CHANGELOG,
  DEFAULT_DATA,
  loadReleaseNotesConfig,
  parseReleaseNotesConfig,
  RELEASE_NOTES_CONFIG,
} from './release-notes/config.js';
export {
  buildEntries,
  compareRunIds,
  emptyReleaseData,
  findRelease,
  isIndependent,
  nextRunId,
  parseReleaseData,
  upsertRun,
  upsertVersion,
} from './release-notes/data.js';
export type { ParsedBody, ParseOptions } from './release-notes/entries.js';
export {
  buildEntry,
  changesetProblems,
  classify,
  firstSentence,
  highestBump,
  KIND_HEADINGS,
  KINDS,
  parseEntryBody,
  sortEntries,
  splitParagraphs,
  SUMMARY_MAX,
} from './release-notes/entries.js';
export { parseChangesetFile } from './release-notes/front-matter.js';
export { capitalise, escapeHtml, renderInline } from './release-notes/markdown.js';
export type { GitHubApi, OriginDeps } from './release-notes/origins.js';
export { resolveOrigins } from './release-notes/origins.js';
export type { Recovery, ReleaseTarget, TargetResult } from './release-notes/release.js';
export {
  decideRecovery,
  existingReleaseProblem,
  parsePublishedPackages,
  releaseArgs,
  releaseTarget,
} from './release-notes/release.js';
export type { RenderConfig } from './release-notes/render.js';
export {
  emptyVersionPointer,
  latestVersions,
  releaseUrl,
  renderDependencyLine,
  renderEntry,
  renderPackageLine,
  renderRootChangelog,
  renderRunNotes,
  renderSections,
  renderVersionNotes,
  runPointer,
  versionPointer,
} from './release-notes/render.js';
export {
  changesetPath,
  formatWithRepoPrettier,
  packageDirs,
  packageVersions,
  pointPackagesToNotes,
  readPendingChangesets,
  readReleaseData,
  workspacePackages,
  writeReleaseData,
} from './release-notes/repo.js';
export type { ChangelogView, GroupView, SectionView } from './release-notes/site.js';
export {
  buildChangelogView,
  changelogVersions,
  formatDate,
  idsIn,
  packageVersionId,
  pageProblems,
  publishedVersions,
  requiredAnchors,
  runAnchor,
  runUpgradeId,
  shortName,
  summaryId,
  upgradeId,
  versionId,
} from './release-notes/site.js';
export type {
  Bump,
  Changeset,
  ChangesetRelease,
  Entry,
  EntryFields,
  FixedReleaseData,
  IndependentReleaseData,
  Kind,
  Origin,
  PendingChangeset,
  PublishedPackage,
  ReleaseData,
  ReleaseNotesConfig,
  ReleaseShape,
  RunRecord,
  Summarised,
  VersionRecord,
} from './release-notes/types.js';
export { compareVersions, isBelowOne, isPrerelease, isVersion } from './release-notes/versions.js';
