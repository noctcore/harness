/*
 * The docs changelog page's model: the release data checked and arranged for
 * display, for either shape, plus the build check that every published version
 * is on the page. The page itself (an Astro component) lives in each docs site;
 * it renders this view.
 *
 * Anchors (stable, safe to link):
 *   v0.12.0                     a version heading (fixed)
 *   upgrading-to-v0.12.0        what an app must read or do to upgrade to it (fixed)
 *   run-2026-12-02              a publish run heading (independent)
 *   upgrading-run-2026-12-02    what to read before taking that run's versions (independent)
 *   harness-v0.9.0              one package at one version, inside its run (independent)
 *   v0.2.0-to-v0.4.0            the block that sums up the earliest releases
 * Explicit ids, because Markdown heading ids can collide across versions
 * (`0.1.10` and `0.11.0`) or lose their dots (`## 0.2.0` becomes `#020`).
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { isIndependent } from './data.js';
import { KIND_HEADINGS, KINDS } from './entries.js';
import { packageDirs, packageVersions } from './repo.js';
import type {
  Entry,
  Kind,
  PublishedPackage,
  ReleaseData,
  ReleaseNotesConfig,
  Summarised,
} from './types.js';
import { compareVersions } from './versions.js';

export const versionId = (version: string): string => `v${version}`;
export const upgradeId = (version: string): string => `upgrading-to-v${version}`;
export const runAnchor = (id: string): string => `run-${id}`;
export const runUpgradeId = (id: string): string => `upgrading-run-${id}`;
export const summaryId = (from: string, to: string): string => `v${from}-to-v${to}`;

/** A package name without its scope: `@noctcore/harness` is `harness`. */
export function shortName(name: string): string {
  return name.replace(/^@[^/]+\//u, '');
}

/** The anchor of one package at one version inside its run: `harness-v0.9.0`. */
export const packageVersionId = (name: string, version: string): string =>
  `${shortName(name)}-v${version}`;

export interface GroupView {
  readonly kind: Kind;
  readonly title: string;
  readonly entries: readonly Entry[];
}

/** One section of the page: a version (fixed) or a publish run (independent). */
export interface SectionView {
  /** The heading: the version, or the run id. */
  readonly title: string;
  readonly date: string;
  readonly id: string;
  readonly upgradeId: string;
  /** The version before this one (fixed), or null. */
  readonly previous: string | null;
  /** What the run published, each with its anchor; empty for a fixed version. */
  readonly packages: readonly (PublishedPackage & { readonly id: string })[];
  readonly groups: readonly GroupView[];
  /** The entries an app has to read before upgrading. */
  readonly upgrade: readonly Entry[];
}

export interface ChangelogView {
  readonly shape: ReleaseNotesConfig['shape'];
  readonly sections: readonly SectionView[];
  readonly summarised: (Summarised & { readonly id: string }) | null;
  /** Every id the page defines, in page order. */
  readonly ids: readonly string[];
}

function groupsOf(entries: readonly Entry[]): GroupView[] {
  return KINDS.map((kind) => ({
    kind,
    title: KIND_HEADINGS[kind],
    entries: entries.filter((entry) => entry.kind === kind),
  })).filter((group) => group.entries.length > 0);
}

/**
 * Arranges checked release data for the page. Throws on anything the page
 * cannot show: a package that is not configured, or an anchor used twice.
 */
export function buildChangelogView(
  data: ReleaseData,
  config: Pick<ReleaseNotesConfig, 'packages' | 'shape'>,
): ChangelogView {
  const ids: string[] = [];
  const claim = (id: string): void => {
    if (ids.includes(id)) throw new Error(`duplicate changelog anchor "${id}"`);
    ids.push(id);
  };
  const known = new Set(config.packages);
  const checkPackages = (entries: readonly Entry[], where: string): void => {
    entries.forEach((entry, at) => {
      for (const name of entry.packages) {
        if (!known.has(name))
          throw new Error(`${where} entry ${at + 1}: unknown package "${name}"`);
      }
    });
  };

  let sections: SectionView[];
  if (isIndependent(data)) {
    sections = data.runs.map((run): SectionView => {
      checkPackages(run.entries, run.id);
      claim(runAnchor(run.id));
      const packages = run.packages.map((pkg) => {
        if (!known.has(pkg.name)) throw new Error(`${run.id}: unknown package "${pkg.name}"`);
        const id = packageVersionId(pkg.name, pkg.version);
        claim(id);
        return { ...pkg, id };
      });
      claim(runUpgradeId(run.id));
      return {
        title: run.id,
        date: run.date,
        id: runAnchor(run.id),
        upgradeId: runUpgradeId(run.id),
        previous: null,
        packages,
        groups: groupsOf(run.entries),
        upgrade: run.entries.filter((entry) => entry.kind === 'behaviour'),
      };
    });
  } else {
    sections = data.versions.map((record, index): SectionView => {
      checkPackages(record.entries, record.version);
      claim(versionId(record.version));
      claim(upgradeId(record.version));
      return {
        title: record.version,
        date: record.date,
        id: versionId(record.version),
        upgradeId: upgradeId(record.version),
        previous: data.versions[index + 1]?.version ?? data.summarised?.to ?? null,
        packages: [],
        groups: groupsOf(record.entries),
        upgrade: record.entries.filter((entry) => entry.kind === 'behaviour'),
      };
    });
  }
  const block =
    data.summarised === null
      ? null
      : { ...data.summarised, id: summaryId(data.summarised.from, data.summarised.to) };
  if (block !== null) claim(block.id);
  return { shape: config.shape, sections, summarised: block, ids };
}

/** "2026-12-02" as "2 December 2026", read as UTC so no time zone shifts it. */
export function formatDate(iso: string): string {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

/** Every `## x.y.z` heading of a CHANGELOG.md, in file order. */
export function changelogVersions(text: string): string[] {
  return [...text.matchAll(/^## (\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\s*$/gmu)].map(
    (match) => match[1] ?? '',
  );
}

/**
 * The versions each configured package has published: the headings of its
 * CHANGELOG.md plus the version its manifest declares now.
 */
export function publishedVersions(
  root: string,
  config: Pick<ReleaseNotesConfig, 'packages'>,
): Map<string, string[]> {
  const dirs = packageDirs(root, config);
  const current = packageVersions(root, config);
  const result = new Map<string, string[]>();
  for (const name of config.packages) {
    const file = path.join(root, dirs.get(name) ?? '', 'CHANGELOG.md');
    const fromFile = existsSync(file) ? changelogVersions(readFileSync(file, 'utf8')) : [];
    const all = new Set([...fromFile, current.get(name) ?? '']);
    all.delete('');
    result.set(
      name,
      [...all].sort((a, b) => compareVersions(b, a)),
    );
  }
  return result;
}

/**
 * The anchors the page must define so every published version is on it.
 * `fixed`: the version and upgrading anchors of each version of the first
 * package. `independent`: the package-version anchor of each version of each
 * package. Versions older than `from` (per package) are covered by the
 * summarised block and left out.
 */
export function requiredAnchors(
  published: ReadonlyMap<string, readonly string[]>,
  config: Pick<ReleaseNotesConfig, 'packages' | 'shape'>,
  from: Readonly<Record<string, string>> = {},
): string[] {
  const keep = (name: string, version: string): boolean => {
    const first = from[name];
    return first === undefined || compareVersions(version, first) >= 0;
  };
  if (config.shape === 'fixed') {
    const primary = config.packages[0] ?? '';
    return (published.get(primary) ?? [])
      .filter((version) => keep(primary, version))
      .flatMap((version) => [versionId(version), upgradeId(version)]);
  }
  return config.packages.flatMap((name) =>
    (published.get(name) ?? [])
      .filter((version) => keep(name, version))
      .map((version) => packageVersionId(name, version)),
  );
}

/** The ids a page defines, in order of appearance. */
export function idsIn(html: string): string[] {
  return [...html.matchAll(/\sid="([^"]+)"/gu)].map((match) => match[1] ?? '');
}

/** What is wrong with a page's ids: a required anchor missing, or an id used twice. */
export function pageProblems(ids: readonly string[], required: readonly string[]): string[] {
  const problems = required.filter((id) => !ids.includes(id)).map((id) => `missing #${id}`);
  const twice = [...new Set(ids.filter((id, at) => ids.indexOf(id) !== at))];
  return [...problems, ...twice.map((id) => `duplicate id "${id}"`)];
}
