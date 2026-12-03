/*
 * The decisions of the release step, kept pure so tests can pin them: which
 * release a publish produced, the exact `gh release create` call for it, and
 * what a recovery run does when the release is missing.
 *
 * `fixed`: one release per version, tagged and titled `v<version>`.
 * `independent`: one release per publish run, tagged and titled by the run id
 * the version step recorded (`2026-12-02`, `2026-12-02.2`).
 */
import { isIndependent } from './data.js';
import type {
  PublishedPackage,
  ReleaseData,
  ReleaseNotesConfig,
  RunRecord,
  VersionRecord,
} from './types.js';
import { isPrerelease } from './versions.js';

/**
 * changesets/action's `published-packages` output (`[{ "name", "version" }]`),
 * or null when it is not that.
 */
export function parsePublishedPackages(output: string): PublishedPackage[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const packages: PublishedPackage[] = [];
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null) return null;
    const { name, version } = item as { name?: unknown; version?: unknown };
    if (typeof name !== 'string' || typeof version !== 'string') return null;
    packages.push({ name, version });
  }
  return packages;
}

/** The release one publish stands for. */
export interface ReleaseTarget {
  /** The tag, which is also the title. */
  readonly tag: string;
  readonly record: VersionRecord | RunRecord;
  /** The per-package tags changesets pushes for it: the proof it was published. */
  readonly packageTags: readonly string[];
  /** The packages and versions it covers. */
  readonly packages: readonly PublishedPackage[];
  readonly prerelease: boolean;
}

export type TargetResult =
  | { readonly ok: true; readonly target: ReleaseTarget }
  | { readonly ok: false; readonly message: string };

function samePackages(a: readonly PublishedPackage[], b: readonly PublishedPackage[]): boolean {
  const key = (list: readonly PublishedPackage[]): string =>
    list
      .map((pkg) => `${pkg.name}@${pkg.version}`)
      .sort()
      .join(' ');
  return key(a) === key(b);
}

/**
 * The release to create. `fixed` reads `version` (the first configured
 * package's manifest version); `independent` reads the newest run of the data.
 * `published` is the publish step's output: the release must be what it
 * published. Null on a recovery run, which proves the publish by its tags.
 */
export function releaseTarget(input: {
  readonly config: Pick<ReleaseNotesConfig, 'packages'>;
  readonly data: ReleaseData;
  readonly version: string;
  readonly published: readonly PublishedPackage[] | null;
}): TargetResult {
  const { config, data, published } = input;
  if (isIndependent(data)) {
    const run = data.runs[0];
    if (run === undefined) return { ok: false, message: 'the release data has no run to release' };
    if (published !== null && !samePackages(published, run.packages)) {
      const said = published.map((pkg) => `${pkg.name}@${pkg.version}`).join(', ') || 'nothing';
      return {
        ok: false,
        message: `the publish step released ${said}, but the newest run in the data, ${run.id}, lists ${run.packages.map((pkg) => `${pkg.name}@${pkg.version}`).join(', ')}`,
      };
    }
    return {
      ok: true,
      target: {
        tag: run.id,
        record: run,
        packageTags: run.packages.map((pkg) => `${pkg.name}@${pkg.version}`),
        packages: run.packages,
        prerelease: run.packages.every((pkg) => isPrerelease(pkg.version)),
      },
    };
  }
  const primary = config.packages[0] ?? '';
  if (
    published !== null &&
    !published.some((pkg) => config.packages.includes(pkg.name) && pkg.version === input.version)
  ) {
    return { ok: false, message: `no package was published at ${input.version}` };
  }
  const record = data.versions.find((candidate) => candidate.version === input.version);
  if (record === undefined)
    return { ok: false, message: `the release data has no entry for ${input.version}` };
  return {
    ok: true,
    target: {
      tag: `v${input.version}`,
      record,
      packageTags: [`${primary}@${input.version}`],
      packages: config.packages.map((name) => ({ name, version: input.version })),
      prerelease: isPrerelease(input.version),
    },
  };
}

/**
 * `gh release create` arguments. A prerelease is marked as one and never
 * becomes the latest release; anything else does.
 */
export function releaseArgs(options: {
  readonly tag: string;
  readonly commit: string;
  readonly notesFile: string;
  readonly prerelease: boolean;
}): string[] {
  const args = [
    'release',
    'create',
    options.tag,
    '--target',
    options.commit,
    '--title',
    options.tag,
    '--notes-file',
    options.notesFile,
  ];
  if (options.prerelease) args.push('--prerelease', '--latest=false');
  else args.push('--latest');
  return args;
}

export type Recovery =
  | { readonly action: 'create'; readonly commit: string }
  | { readonly action: 'noop' | 'fail'; readonly message: string };

/**
 * What a recovery run does when a release is missing. The per-package tags
 * changesets/action pushes after a publish are the proof it went out, and
 * their commit is the release target.
 *
 * - Every tag exists, on one commit: create the release there.
 * - Some tags exist and some do not, or they sit on different commits: fail,
 *   since the publish stopped part way and needs a person.
 * - No tag, and a person asked for the recovery (`--recover`): fail, because
 *   what they expected to recover is not there.
 * - No tag, on an automatic recovery (every manual workflow run with nothing
 *   pending sets RELEASE_RECOVER): fail when a package is on npm at its version
 *   (published, but the tags are missing) or npm could not be asked; do nothing
 *   when none is, since then there is nothing to recover.
 */
export async function decideRecovery(input: {
  readonly name: string;
  readonly tags: readonly string[];
  /** The commit of each tag, in the order of `tags`; null for a missing tag. */
  readonly tagCommits: readonly (string | null)[];
  readonly explicit: boolean;
  /** Whether any of the packages is on npm at its version; null when npm cannot be asked. */
  readonly onNpm: () => Promise<boolean | null>;
}): Promise<Recovery> {
  const tagList = input.tags.join(', ');
  const present = input.tagCommits.filter((commit): commit is string => commit !== null);
  if (present.length === input.tags.length && present.length > 0) {
    const commits = [...new Set(present)];
    if (commits.length === 1) return { action: 'create', commit: commits[0] ?? '' };
    return {
      action: 'fail',
      message: `the tags of ${input.name} (${tagList}) point at different commits; tag the release by hand`,
    };
  }
  if (present.length > 0) {
    const missing = input.tags.filter((_, index) => input.tagCommits[index] === null).join(', ');
    return {
      action: 'fail',
      message: `${input.name} is missing the tags ${missing}: the publish stopped part way, so the tags and the release need a person`,
    };
  }
  if (input.explicit) {
    return {
      action: 'fail',
      message: `asked to recover the release ${input.name}, but there is no tag ${tagList}; check that the publish run finished`,
    };
  }
  const onNpm = await input.onNpm();
  if (onNpm === false) {
    return {
      action: 'noop',
      message: `${input.name} is not on npm and has no tag ${tagList}: nothing to recover`,
    };
  }
  return {
    action: 'fail',
    message:
      onNpm === true
        ? `${input.name} is on npm but there is no tag ${tagList}: the publish run did not finish, so the tags and the release need a person`
        : `could not ask npm whether ${input.name} is published, and there is no tag ${tagList}`,
  };
}

/** The lines of release notes that say what a release covers: its version (fixed) or what its run published (independent). */
const COVER_LINE = /^(?:Every package is released at |This run published ).*$/mu;

/**
 * Whether a GitHub release that already exists under the target tag covers
 * the same release: its title is the tag, and its body holds the line of the
 * notes that names the version, or every package and version of the run.
 * Null when it does; otherwise why not, for a loud failure (a tag reused by a
 * different run must never pass as "nothing to do").
 */
export function existingReleaseProblem(
  existing: { readonly name?: unknown; readonly body?: unknown },
  tag: string,
  notes: string,
): string | null {
  const name = typeof existing.name === 'string' ? existing.name : '';
  const body = typeof existing.body === 'string' ? existing.body.replace(/\r\n/gu, '\n') : '';
  if (name !== tag) return `its title is ${JSON.stringify(name)}, not ${JSON.stringify(tag)}`;
  const line = COVER_LINE.exec(notes)?.[0];
  if (line === undefined) return 'the notes name no version or run to compare it with';
  if (!body.includes(line)) return `its body does not say ${JSON.stringify(line)}`;
  return null;
}
