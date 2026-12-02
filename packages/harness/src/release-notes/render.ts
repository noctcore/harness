/*
 * Renders the release notes from the data: the GitHub release body of a
 * version (`fixed`) or of a publish run (`independent`), the root CHANGELOG.md,
 * and the lines a package's own CHANGELOG.md gets. Pure: the repository, the
 * site and the wording come from the configuration.
 */
import { KIND_HEADINGS, KINDS } from './entries.js';
import type {
  Entry,
  EntryFields,
  FixedReleaseData,
  IndependentReleaseData,
  PublishedPackage,
  ReleaseData,
  ReleaseNotesConfig,
  RunRecord,
  VersionRecord,
} from './types.js';
import { compareVersions, isBelowOne } from './versions.js';

/** The parts of the configuration the text depends on. */
export type RenderConfig = Pick<
  ReleaseNotesConfig,
  'repo' | 'site' | 'shape' | 'packages' | 'label' | 'preOneWarning' | 'changelog' | 'data'
>;

const repoUrl = (config: RenderConfig): string => `https://github.com/${config.repo}`;

/** The URL of the GitHub release with this tag. */
export function releaseUrl(config: RenderConfig, tag: string): string {
  return `${repoUrl(config)}/releases/tag/${tag}`;
}

/** "every `@noctcore/auth*` package", or "every package" with no label. */
function everyPackage(config: RenderConfig): string {
  return config.label === '' ? 'every package' : `every ${config.label} package`;
}

function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** "a", "a and b", "a, b and c". */
function listing(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1) ?? ''}`;
}

function indent(text: string, prefix = '  '): string {
  return text
    .split('\n')
    .map((line) => (line.trim() === '' ? '' : `${prefix}${line}`))
    .join('\n');
}

function links(config: RenderConfig, entry: Pick<Entry, 'pr' | 'docs'>): string {
  const parts: string[] = [];
  if (entry.pr !== null) parts.push(`[#${entry.pr}](${repoUrl(config)}/pull/${entry.pr})`);
  if (entry.docs !== null) parts.push(`[docs](${config.site}${entry.docs})`);
  return parts.length > 0 ? ` (${parts.join(', ')})` : '';
}

function warning(config: RenderConfig): string {
  const text = config.preOneWarning ?? '';
  return ['> [!WARNING]', ...text.split('\n').map((line) => `> ${line}`)].join('\n');
}

/** One entry of the notes: the summary line, then its labelled paragraphs and the full text folded. */
export function renderEntry(entry: Entry, config: RenderConfig): string {
  const names = entry.packages.map((name) => `\`${name}\``).join(', ');
  const blocks = [`- ${names === '' ? '' : `${names}: `}${entry.summary}${links(config, entry)}`];
  if (entry.behaviourChange !== null) {
    blocks.push(indent(`**Behaviour change:** ${entry.behaviourChange}`));
  }
  if (entry.actionNeeded !== null) blocks.push(indent(`**Action needed:** ${entry.actionNeeded}`));
  if (entry.body !== '') {
    blocks.push(indent(`<details><summary>Details</summary>\n\n${entry.body}\n\n</details>`));
  }
  return blocks.join('\n\n');
}

/** The grouped sections of one release, with headings at the given level. */
export function renderSections(
  entries: readonly Entry[],
  config: RenderConfig,
  level = '###',
): string {
  const sections = KINDS.map((kind) => {
    const inKind = entries.filter((entry) => entry.kind === kind);
    if (inKind.length === 0) return null;
    return [
      `${level} ${KIND_HEADINGS[kind]}`,
      ...inKind.map((entry) => renderEntry(entry, config)),
    ].join('\n\n');
  }).filter((section): section is string => section !== null);
  return sections.length > 0 ? sections.join('\n\n') : 'No changes in this release.';
}

function footer(config: RenderConfig): string {
  return `The full history is on the [changelog page](${config.site}/changelog/) and in [${config.changelog}](${repoUrl(config)}/blob/main/${config.changelog}).`;
}

/** "`@noctcore/harness` 0.9.0 and `@noctcore/harness-mutation` 0.2.0". */
function publishedList(packages: readonly PublishedPackage[]): string {
  return listing(packages.map((pkg) => `\`${pkg.name}\` ${pkg.version}`));
}

/**
 * The GitHub release body of one version of a `fixed` group: the warning while
 * the version is below 1.0.0, the packages it covers, the grouped entries and
 * a pointer to the full history.
 */
export function renderVersionNotes(record: VersionRecord, config: RenderConfig): string {
  const names = config.packages.map((name) => `\`${name}\``).join(', ');
  const parts: string[] = [];
  if (config.preOneWarning !== null && isBelowOne(record.version)) parts.push(warning(config));
  parts.push(
    `Every package is released at ${record.version}, and they are meant to be upgraded together: ${names}.`,
    renderSections(record.entries, config),
    footer(config),
  );
  return `${parts.join('\n\n')}\n`;
}

/**
 * The GitHub release body of one publish run of `independent` packages: the
 * warning while any of them is below 1.0.0, every package and version the run
 * published, the grouped entries and a pointer to the full history.
 */
export function renderRunNotes(run: RunRecord, config: RenderConfig): string {
  const parts: string[] = [];
  if (config.preOneWarning !== null && run.packages.some((pkg) => isBelowOne(pkg.version))) {
    parts.push(warning(config));
  }
  parts.push(
    `This run published ${publishedList(run.packages)}.`,
    renderSections(run.entries, config),
    footer(config),
  );
  return `${parts.join('\n\n')}\n`;
}

/** The newest version of each package across the runs. */
export function latestVersions(data: IndependentReleaseData): Map<string, string> {
  const latest = new Map<string, string>();
  for (const run of data.runs) {
    for (const pkg of run.packages) {
      const known = latest.get(pkg.name);
      if (known === undefined || compareVersions(pkg.version, known) > 0)
        latest.set(pkg.name, pkg.version);
    }
  }
  return latest;
}

function generatedNote(config: RenderConfig): string {
  return `<!-- Generated from ${config.data} by harness release-notes. Edit the changesets, not this file. -->`;
}

function summarisedBlock(data: ReleaseData): string[] {
  if (data.summarised === null || data.summarised === undefined) return [];
  return [`## ${data.summarised.from} to ${data.summarised.to}`, data.summarised.text];
}

function fixedChangelog(data: FixedReleaseData, config: RenderConfig): string[] {
  const newest = data.versions[0]?.version;
  const parts = [
    `${capitalise(everyPackage(config))} shares one version, so one section covers all of them. The same notes are on the [docs site](${config.site}/changelog/) and in the GitHub release of each version.`,
  ];
  if (config.preOneWarning !== null && newest !== undefined && isBelowOne(newest))
    parts.push(warning(config));
  for (const record of data.versions) {
    parts.push(`## ${record.version} (${record.date})`, renderSections(record.entries, config));
  }
  return parts;
}

function independentChangelog(data: IndependentReleaseData, config: RenderConfig): string[] {
  const parts = [
    `Each package has its own version. Each section is one publish run, named by its date, with every package and version it published. The same notes are on the [docs site](${config.site}/changelog/) and in the GitHub release of each run.`,
  ];
  const belowOne = [...latestVersions(data).values()].some((version) => isBelowOne(version));
  if (config.preOneWarning !== null && belowOne) parts.push(warning(config));
  for (const run of data.runs) {
    parts.push(
      `## ${run.id}`,
      `Published ${publishedList(run.packages)}.`,
      renderSections(run.entries, config),
    );
  }
  return parts;
}

/** The combined root CHANGELOG.md, rendered from the whole data file. */
export function renderRootChangelog(data: ReleaseData, config: RenderConfig): string {
  const body = 'runs' in data ? independentChangelog(data, config) : fixedChangelog(data, config);
  const parts = ['# Changelog', generatedNote(config), ...body, ...summarisedBlock(data)];
  return `${parts.join('\n\n')}\n`;
}

/**
 * One entry of a package's own CHANGELOG.md (what the changelog function hands
 * changesets): the summary with its links, then the behaviour change and the
 * action needed. No commit hash and no author line; the full text is in the
 * release.
 */
export function renderPackageLine(
  fields: EntryFields,
  config: RenderConfig,
  options: { readonly pr?: number | null } = {},
): string {
  const lines = [
    `- ${fields.summary}${links(config, { pr: options.pr ?? null, docs: fields.docs })}`,
  ];
  if (fields.behaviourChange !== null) {
    lines.push(indent(`**Behaviour change:** ${fields.behaviourChange}`));
  }
  if (fields.actionNeeded !== null) lines.push(indent(`**Action needed:** ${fields.actionNeeded}`));
  return `\n\n${lines.join('\n\n')}\n`;
}

/**
 * The dependency line of a package's CHANGELOG.md. A `fixed` group writes none:
 * every package moves together, so a dependency bump says nothing a reader
 * needs. An `independent` package lists the internal dependencies it now uses.
 */
export function renderDependencyLine(
  dependencies: readonly { readonly name: string; readonly newVersion: string }[],
  config: Pick<RenderConfig, 'shape'>,
): string {
  if (config.shape === 'fixed' || dependencies.length === 0) return '';
  const names = dependencies.map((dep) => `\`${dep.name}@${dep.newVersion}\``).join(', ');
  return `\n\n- Updated dependencies: ${names}\n`;
}

/** The line every package section of a `fixed` version starts with: where the full notes are. */
export function versionPointer(version: string, config: RenderConfig): string {
  return `Release notes for ${everyPackage(config)} in ${version}, with the full text of each entry: [v${version}](${releaseUrl(config, `v${version}`)}).`;
}

/** The line a `fixed` package with no change of its own gets instead of changesets' "No changes in this release.". */
export function emptyVersionPointer(version: string, config: RenderConfig): string {
  return `No changes of its own: ${everyPackage(config)} is released together. See the [${version} release notes](${releaseUrl(config, `v${version}`)}).`;
}

/** The line every package section of an `independent` run starts with. */
export function runPointer(runId: string, config: RenderConfig): string {
  return `Release notes for the publish run with this version, with every package it published and the full text of each entry: [${runId}](${releaseUrl(config, runId)}).`;
}
