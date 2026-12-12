/**
 * `@noctcore/harness/verdict`: reviewer verdicts pinned to the tree they judged.
 * `treeFingerprint` names a tree, `parseVerdict` reads a reviewer's token,
 * `judgeReviewer` decides one reviewer against the tree, and `recordPath` and
 * the store functions place and read the records. No network.
 */
export type { FileReader } from './manifest.js';
export {
  DEFAULT_ACCEPT,
  exitCodeFor,
  type IReviewerResult,
  judgeReviewer,
  type RecordLookup,
  type VerdictStatus,
} from './verdict/check.js';
export { type IVerdictConfig, loadVerdictConfig } from './verdict/config.js';
export {
  hashEntries,
  type IFileDigest,
  type IFingerprintDeps,
  type ITreeFingerprint,
  treeFingerprint,
} from './verdict/fingerprint.js';
export { parseVerdict } from './verdict/parse.js';
export {
  branchSegment,
  isValidReviewer,
  type IVerdictRecord,
  recordPath,
  sameReviewer,
  serializeRecord,
  VERDICT_SCHEMA_VERSION,
} from './verdict/record.js';
export { readRecord, writeAtomic } from './verdict/store.js';
