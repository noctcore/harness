/*
 * The data file, `changelog/releases.json`, in its two shapes:
 *
 *   fixed        { "versions": [{ "version", "date", "entries" }], "summarised" }
 *   independent  { "runs": [{ "id", "date", "packages": [{ "name", "version" }], "entries" }], "summarised" }
 *
 * Both are newest first and share the entry shape (`Entry`). `summarised` is
 * `{ "from", "to", "text" }` or null: the earliest releases in one block.
 * Reading checks the whole file, so a renderer never meets a malformed record.
 */
import { buildEntry, KINDS, sortEntries } from './entries.js';
import type {
  Entry,
  FixedReleaseData,
  IndependentReleaseData,
  Origin,
  PendingChangeset,
  PublishedPackage,
  ReleaseData,
  ReleaseShape,
  RunRecord,
  Summarised,
  VersionRecord,
} from './types.js';
import { compareVersions, isVersion } from './versions.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const RUN_ID = /^(\d{4}-\d{2}-\d{2})(?:\.([2-9]|[1-9]\d+))?$/u;
const BUMP_VALUES = new Set(['major', 'minor', 'patch']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function checkEntry(raw: unknown, where: string): Entry {
  if (!isRecord(raw)) throw new Error(`${where}: an entry must be an object`);
  const {
    kind,
    packages,
    bump,
    summary,
    behaviourChange,
    actionNeeded,
    docs,
    body,
    pr,
    issues,
    commit,
  } = raw;
  if (typeof kind !== 'string' || !(KINDS as readonly string[]).includes(kind)) {
    throw new Error(`${where}: unknown kind ${JSON.stringify(kind)}`);
  }
  if (!Array.isArray(packages) || !packages.every((name) => typeof name === 'string')) {
    throw new Error(`${where}: "packages" must be a list of names`);
  }
  if (bump !== null && !(typeof bump === 'string' && BUMP_VALUES.has(bump))) {
    throw new Error(`${where}: "bump" must be major, minor, patch or null`);
  }
  if (typeof summary !== 'string' || summary.trim() === '' || summary.includes('\n')) {
    throw new Error(`${where}: "summary" must be one line of text`);
  }
  if (!nullableString(behaviourChange) || !nullableString(actionNeeded)) {
    throw new Error(`${where}: "behaviourChange" and "actionNeeded" must be text or null`);
  }
  if (docs !== null && !(typeof docs === 'string' && /^\/(?!\/)\S*$/u.test(docs))) {
    throw new Error(`${where}: "docs" must be a path under the site, starting with /, or null`);
  }
  if (typeof body !== 'string') throw new Error(`${where}: "body" must be text`);
  if (pr !== null && !Number.isInteger(pr))
    throw new Error(`${where}: "pr" must be a number or null`);
  if (!Array.isArray(issues) || !issues.every((issue) => Number.isInteger(issue))) {
    throw new Error(`${where}: "issues" must be a list of numbers`);
  }
  if (!nullableString(commit)) throw new Error(`${where}: "commit" must be text or null`);
  if (
    kind === 'behaviour' &&
    behaviourChange === null &&
    actionNeeded === null &&
    bump !== 'major'
  ) {
    throw new Error(
      `${where}: a behaviour entry needs a behaviour change, an action or a major bump`,
    );
  }
  return raw as unknown as Entry;
}

function checkEntries(raw: unknown, where: string): Entry[] {
  if (!Array.isArray(raw)) throw new Error(`${where}: "entries" must be a list`);
  return raw.map((entry, index) => checkEntry(entry, `${where} entry ${index + 1}`));
}

function checkSummarised(raw: unknown): Summarised | null {
  if (raw === null || raw === undefined) return null;
  if (
    !isRecord(raw) ||
    typeof raw['from'] !== 'string' ||
    typeof raw['to'] !== 'string' ||
    typeof raw['text'] !== 'string'
  ) {
    throw new Error('"summarised" must be { from, to, text } or null');
  }
  return raw as unknown as Summarised;
}

function checkVersions(raw: unknown): VersionRecord[] {
  if (!Array.isArray(raw)) throw new Error('"versions" must be a list');
  const seen = new Set<string>();
  return raw.map((record, index): VersionRecord => {
    if (
      !isRecord(record) ||
      typeof record['version'] !== 'string' ||
      !isVersion(record['version'])
    ) {
      throw new Error(`versions[${index}]: "version" must be a version such as 1.2.3`);
    }
    const version = record['version'];
    if (seen.has(version)) throw new Error(`${version} appears twice`);
    seen.add(version);
    if (typeof record['date'] !== 'string' || !DATE.test(record['date'])) {
      throw new Error(`${version}: "date" must be YYYY-MM-DD`);
    }
    const previous = raw[index - 1] as { version?: string } | undefined;
    if (previous?.version !== undefined && compareVersions(previous.version, version) < 0) {
      throw new Error(
        `versions must run newest first: ${previous.version} comes before ${version}`,
      );
    }
    return { version, date: record['date'], entries: checkEntries(record['entries'], version) };
  });
}

/** Orders run ids: by date, then by the same-day suffix. */
export function compareRunIds(a: string, b: string): number {
  const left = RUN_ID.exec(a);
  const right = RUN_ID.exec(b);
  if (left === null || right === null) throw new Error(`not a run id: ${left === null ? a : b}`);
  const byDate = (left[1] ?? '').localeCompare(right[1] ?? '');
  if (byDate !== 0) return byDate;
  return Number(left[2] ?? '1') - Number(right[2] ?? '1');
}

function checkPackages(raw: unknown, where: string): PublishedPackage[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`${where}: "packages" must list the packages the run published`);
  }
  return raw.map((pkg, index): PublishedPackage => {
    if (!isRecord(pkg) || typeof pkg['name'] !== 'string' || typeof pkg['version'] !== 'string') {
      throw new Error(`${where}: packages[${index}] must be { name, version }`);
    }
    if (!isVersion(pkg['version']))
      throw new Error(`${where}: ${pkg['name']} has no valid version`);
    return { name: pkg['name'], version: pkg['version'] };
  });
}

function checkRuns(raw: unknown): RunRecord[] {
  if (!Array.isArray(raw)) throw new Error('"runs" must be a list');
  const seen = new Set<string>();
  return raw.map((record, index): RunRecord => {
    if (!isRecord(record) || typeof record['id'] !== 'string' || !RUN_ID.test(record['id'])) {
      throw new Error(`runs[${index}]: "id" must be a date such as 2026-12-02, or 2026-12-02.2`);
    }
    const id = record['id'];
    if (seen.has(id)) throw new Error(`the run ${id} appears twice`);
    seen.add(id);
    if (record['date'] !== id.slice(0, 10))
      throw new Error(`${id}: "date" must be the date of its id`);
    const previous = raw[index - 1] as { id?: string } | undefined;
    if (previous?.id !== undefined && compareRunIds(previous.id, id) < 0) {
      throw new Error(`runs must run newest first: ${previous.id} comes before ${id}`);
    }
    return {
      id,
      date: id.slice(0, 10),
      packages: checkPackages(record['packages'], id),
      entries: checkEntries(record['entries'], id),
    };
  });
}

/**
 * Checks parsed `releases.json` against the shape the configuration names.
 * Throws, naming the record, on anything a renderer could not use.
 */
export function parseReleaseData(raw: unknown, shape: ReleaseShape): ReleaseData {
  if (!isRecord(raw)) throw new Error('the release data must be a JSON object');
  const summarised = checkSummarised(raw['summarised']);
  if (shape === 'fixed') {
    if ('runs' in raw) throw new Error('a fixed release data file has "versions", not "runs"');
    return { versions: checkVersions(raw['versions'] ?? []), summarised };
  }
  if ('versions' in raw)
    throw new Error('an independent release data file has "runs", not "versions"');
  return { runs: checkRuns(raw['runs'] ?? []), summarised };
}

/** An empty data file of a shape. */
export function emptyReleaseData(shape: ReleaseShape): ReleaseData {
  return shape === 'fixed' ? { versions: [], summarised: null } : { runs: [], summarised: null };
}

/** Whether data is in the `independent` shape. */
export function isIndependent(data: ReleaseData): data is IndependentReleaseData {
  return 'runs' in data;
}

/** Adds or replaces one version, newest first. */
export function upsertVersion(data: FixedReleaseData, record: VersionRecord): FixedReleaseData {
  const versions = data.versions.filter((existing) => existing.version !== record.version);
  versions.push(record);
  versions.sort((a, b) => compareVersions(b.version, a.version));
  return { ...data, versions };
}

/** Adds or replaces one run, newest first. */
export function upsertRun(data: IndependentReleaseData, record: RunRecord): IndependentReleaseData {
  const runs = data.runs.filter((existing) => existing.id !== record.id);
  runs.push(record);
  runs.sort((a, b) => compareRunIds(b.id, a.id));
  return { ...data, runs };
}

/**
 * The id of a new run whose version step ran on `date` (UTC): the date, or the
 * date with the next same-day suffix. The id is the version step's date, not
 * the publish date, so the Version Packages PR shows the id that is released.
 */
export function nextRunId(runs: readonly Pick<RunRecord, 'id'>[], date: string): string {
  const sameDay = runs.filter((run) => run.id.slice(0, 10) === date);
  if (sameDay.length === 0) return date;
  const highest = Math.max(...sameDay.map((run) => Number(RUN_ID.exec(run.id)?.[2] ?? '1')));
  return `${date}.${highest + 1}`;
}

/** The entries of a release from its changesets and their origins, in section order. */
export function buildEntries(
  changesets: readonly PendingChangeset[],
  origins: Readonly<Record<string, Partial<Origin>>>,
  options: { readonly site?: string } = {},
): Entry[] {
  const entries = changesets
    .map((changeset) => buildEntry(changeset, origins[changeset.id], options))
    .filter((entry): entry is Entry => entry !== null);
  return sortEntries(entries);
}

/** Finds the record a release tag or name stands for: `v1.2.3`, `1.2.3` or a run id. */
export function findRelease(
  data: ReleaseData,
  name: string,
): VersionRecord | RunRecord | undefined {
  if (isIndependent(data)) return data.runs.find((run) => run.id === name);
  const version = name.replace(/^v/u, '');
  return data.versions.find((record) => record.version === version);
}
