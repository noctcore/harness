/**
 * The `verdict` section of `.noctcore/harness.json`:
 *
 *   { "verdict": { "dir": ".verdicts", "accept": ["MERGE", "PASS"] } }
 *
 * `dir` is where records live (a gitignored folder, relative to the repo root);
 * `accept` lists the tokens that count as a pass. An absent or unparseable
 * manifest, or an absent section, gives the defaults: no dir, `MERGE` and `PASS`.
 */
import { type FileReader, resolveDefaultManifest } from '../manifest.js';
import { DEFAULT_ACCEPT } from './check.js';

export interface IVerdictConfig {
  dir: string | undefined;
  accept: readonly string[];
}

/** The config, or the reason the section is unusable. */
export function loadVerdictConfig(
  repo: string,
  read: FileReader,
  warn: (message: string) => void,
): IVerdictConfig | { error: string } {
  const found = resolveDefaultManifest(repo, read);
  if (found.kind === 'conflict') return { error: found.message };
  if (found.kind === 'legacy') warn(found.warning);
  const defaults: IVerdictConfig = { dir: undefined, accept: DEFAULT_ACCEPT };
  if (found.raw === null) return defaults;

  let root: unknown;
  try {
    root = JSON.parse(found.raw);
  } catch {
    return defaults;
  }
  if (typeof root !== 'object' || root === null) return defaults;
  const section = (root as Record<string, unknown>).verdict;
  if (section === undefined) return defaults;
  if (typeof section !== 'object' || section === null || Array.isArray(section)) {
    return { error: 'verdict in the manifest must be an object' };
  }
  const { dir, accept } = section as Record<string, unknown>;
  if (dir !== undefined && (typeof dir !== 'string' || dir === '')) {
    return { error: 'verdict.dir in the manifest must be a non-empty string' };
  }
  if (
    accept !== undefined &&
    (!Array.isArray(accept) ||
      accept.length === 0 ||
      !accept.every((t) => typeof t === 'string' && /^[A-Z][A-Z0-9_]*$/u.test(t)))
  ) {
    return {
      error: 'verdict.accept in the manifest must be a non-empty list of upper-case tokens',
    };
  }
  return {
    dir: dir as string | undefined,
    accept: (accept as string[] | undefined) ?? DEFAULT_ACCEPT,
  };
}
