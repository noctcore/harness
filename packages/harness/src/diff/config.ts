import { type FileReader, resolveDefaultManifest, resolveSchema } from '../manifest.js';

/** The `diff.budget` key of the manifest. */
export interface DiffBudgetConfig {
  readonly maxChangedLines?: number;
  readonly maxChangedFiles?: number;
  readonly exclude?: readonly string[];
}

/**
 * The `diff.guard` key of the manifest. Every list ADDS to the guard's defaults; none can
 * remove one, so a branch cannot narrow the guard by editing its own manifest (and that
 * edit is a `gate-config` finding anyway, since the manifest is under a protected path).
 */
export interface DiffGuardConfig {
  /** More protected path globs; any change under one is a `gate-config` finding. */
  readonly protected?: readonly string[];
  /** More test-file globs (where `focus-or-skip` and `assertion-gutting` look). */
  readonly testFiles?: readonly string[];
  /** More source-file globs (where `new-suppression` looks, outside test files). */
  readonly sourceFiles?: readonly string[];
  /** More assertion markers, matched as text in a line (for `assertion-gutting`). */
  readonly assertions?: readonly string[];
}

/** The `diff` key of `.noctcore/harness.json`. */
export interface DiffConfig {
  /** The base ref a diff command uses when `--base` is not given. */
  readonly base?: string;
  readonly budget?: DiffBudgetConfig;
  readonly guard?: DiffGuardConfig;
}

/** The manifest's diff settings, or why they cannot be read (always a `blocked` run). */
export type DiffConfigOutcome =
  | { readonly kind: 'ok'; readonly config: DiffConfig; readonly warning?: string }
  | { readonly kind: 'invalid'; readonly reason: string };

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string' && entry !== '');
}

const GUARD_LISTS = ['protected', 'testFiles', 'sourceFiles', 'assertions'] as const;

/** Validate `diff.guard`: an object whose known keys are lists of non-empty strings. */
function parseGuard(guard: unknown): DiffGuardConfig | string {
  if (typeof guard !== 'object' || guard === null || Array.isArray(guard)) {
    return 'the manifest key "diff.guard" is not an object';
  }
  const raw = guard as Record<string, unknown>;
  const parsed: Record<string, readonly string[]> = {};
  for (const key of GUARD_LISTS) {
    const value = raw[key];
    if (value === undefined) continue;
    if (!isStringList(value)) {
      return `the manifest key "diff.guard.${key}" is not a list of non-empty strings`;
    }
    parsed[key] = value;
  }
  return parsed;
}

/** Validate a parsed `diff` value. Anything off is a reason, never a silent default. */
function parseDiff(diff: unknown): DiffConfigOutcome {
  if (typeof diff !== 'object' || diff === null || Array.isArray(diff)) {
    return { kind: 'invalid', reason: 'the manifest key "diff" is not an object' };
  }
  const raw = diff as Record<string, unknown>;
  let base: string | undefined;
  if (raw.base !== undefined) {
    if (typeof raw.base !== 'string' || raw.base.trim() === '') {
      return { kind: 'invalid', reason: 'the manifest key "diff.base" is not a non-empty string' };
    }
    base = raw.base;
  }
  let budget: DiffBudgetConfig | undefined;
  if (raw.budget !== undefined) {
    if (typeof raw.budget !== 'object' || raw.budget === null || Array.isArray(raw.budget)) {
      return { kind: 'invalid', reason: 'the manifest key "diff.budget" is not an object' };
    }
    const b = raw.budget as Record<string, unknown>;
    for (const key of ['maxChangedLines', 'maxChangedFiles'] as const) {
      if (b[key] !== undefined && !isCount(b[key])) {
        return {
          kind: 'invalid',
          reason: `the manifest key "diff.budget.${key}" is not a whole number of at least 0`,
        };
      }
    }
    if (
      b.exclude !== undefined &&
      !(Array.isArray(b.exclude) && b.exclude.every((entry) => typeof entry === 'string'))
    ) {
      return {
        kind: 'invalid',
        reason: 'the manifest key "diff.budget.exclude" is not a list of glob strings',
      };
    }
    budget = {
      ...(b.maxChangedLines === undefined ? {} : { maxChangedLines: b.maxChangedLines as number }),
      ...(b.maxChangedFiles === undefined ? {} : { maxChangedFiles: b.maxChangedFiles as number }),
      ...(b.exclude === undefined ? {} : { exclude: b.exclude as string[] }),
    };
  }
  let guard: DiffGuardConfig | undefined;
  if (raw.guard !== undefined) {
    const parsed = parseGuard(raw.guard);
    if (typeof parsed === 'string') return { kind: 'invalid', reason: parsed };
    guard = parsed;
  }
  return {
    kind: 'ok',
    config: {
      ...(base === undefined ? {} : { base }),
      ...(budget === undefined ? {} : { budget }),
      ...(guard === undefined ? {} : { guard }),
    },
  };
}

/**
 * Read the `diff` key of the default manifest (`.noctcore/harness.json`, with the
 * legacy fallback and the both-present conflict that every manifest read has, through
 * {@link resolveDefaultManifest}). An absent manifest, or one with no `diff` key, is an
 * empty config; a manifest that cannot be read or has a malformed `diff` is `invalid`,
 * because a gate that cannot read its own limits must not pass.
 */
export function loadDiffConfig(dir: string, read: FileReader): DiffConfigOutcome {
  const found = resolveDefaultManifest(dir, read);
  if (found.kind === 'conflict') return { kind: 'invalid', reason: found.message };
  if (found.raw === null) return { kind: 'ok', config: {} };
  let value: unknown;
  try {
    value = JSON.parse(found.raw);
  } catch (error) {
    return {
      kind: 'invalid',
      reason: `${found.path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { kind: 'invalid', reason: `${found.path} has no JSON object at its root` };
  }
  const root = value as Record<string, unknown>;
  // The same gate as `check`: a manifest from a newer runner may mean something else by `diff`.
  const schema = resolveSchema(root.schemaVersion);
  if (schema.tooNew) {
    const label = Number.isFinite(schema.found) ? String(schema.found) : 'an unrecognized value';
    return {
      kind: 'invalid',
      reason: `${found.path} declares schemaVersion ${label}, which this runner does not understand: upgrade @noctcore/harness`,
    };
  }
  const diff = root.diff;
  const warning = found.kind === 'legacy' ? found.warning : undefined;
  const parsed = diff === undefined ? ({ kind: 'ok', config: {} } as const) : parseDiff(diff);
  return parsed.kind === 'ok' && warning !== undefined ? { ...parsed, warning } : parsed;
}
