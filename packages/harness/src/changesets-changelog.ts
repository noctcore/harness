/*
 * `@noctcore/harness/changesets-changelog`: the changelog functions
 * `changeset version` loads to write each package's own CHANGELOG.md. Point
 * `.changeset/config.json` at it:
 *
 *   "changelog": "@noctcore/harness/changesets-changelog"
 *
 * or, with a configuration file other than `.noctcore/release-notes.json`:
 *
 *   "changelog": ["@noctcore/harness/changesets-changelog", { "config": "release/notes.json" }]
 *
 * An entry is rendered the way the combined notes render it (summary, PR and
 * docs links, behaviour change, action needed), with no commit hash and no
 * author line. A `fixed` group writes no "Updated dependencies" lines; an
 * `independent` package lists the internal dependencies it now uses. PR
 * numbers come from `harness release-notes version`, which looks them up before
 * changesets runs and names a file of them in RELEASE_NOTES_META; run without
 * it, entries carry no PR link. No network call.
 */
import { readFileSync } from 'node:fs';
import process from 'node:process';

import { loadReleaseNotesConfig, RELEASE_NOTES_CONFIG } from './release-notes/config.js';
import { parseEntryBody } from './release-notes/entries.js';
import { renderDependencyLine, renderPackageLine } from './release-notes/render.js';
import type { ReleaseNotesConfig } from './release-notes/types.js';

/** What changesets hands the functions as the second item of the `changelog` option. */
export interface ChangelogOptions {
  /** The configuration file, relative to the repository root. */
  readonly config?: string;
}

const configs = new Map<string, ReleaseNotesConfig>();
let origins: Record<string, { pr?: number | null }> | undefined;

function configFor(options: ChangelogOptions | null | undefined): ReleaseNotesConfig {
  const file = options?.config ?? RELEASE_NOTES_CONFIG;
  const key = `${process.cwd()}\0${file}`;
  let config = configs.get(key);
  if (config === undefined) {
    config = loadReleaseNotesConfig(process.cwd(), file);
    configs.set(key, config);
  }
  return config;
}

function prOf(id: string): number | null {
  if (origins === undefined) {
    const file = process.env['RELEASE_NOTES_META'];
    origins = file
      ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, { pr?: number | null }>)
      : {};
  }
  return origins[id]?.pr ?? null;
}

/** One changeset's entry in a package changelog. */
export function getReleaseLine(
  changeset: { readonly id: string; readonly summary: string },
  _type?: unknown,
  options?: ChangelogOptions | null,
): Promise<string> {
  const config = configFor(options);
  const { fields } = parseEntryBody(changeset.summary, { site: config.site });
  return Promise.resolve(renderPackageLine(fields, config, { pr: prOf(changeset.id) }));
}

/** The dependency line of a package changelog: none in a `fixed` group. */
export function getDependencyReleaseLine(
  _changesets: unknown,
  dependenciesUpdated: readonly { readonly name: string; readonly newVersion: string }[],
  options?: ChangelogOptions | null,
): Promise<string> {
  return Promise.resolve(renderDependencyLine(dependenciesUpdated, configFor(options)));
}

/** Forgets the cached configuration and PR numbers (for tests that change them). */
export function resetChangelogCache(): void {
  configs.clear();
  origins = undefined;
}
