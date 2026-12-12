import { compileGlob } from './glob.js';
import { BAD_TRAILER, DETECTOR_IDS, type DetectorId, type GuardFinding } from './guard.js';

/*
 * `Diff-Guard` trailers: how a branch acknowledges a finding that is legitimate (a test
 * deleted with its feature, a gate change that is the task itself). A commit in the range
 * carries
 *
 *   Diff-Guard: <detector-id> <path-glob>: <reason>
 *
 * and a finding of that detector whose file matches the glob is reported as acknowledged,
 * with the reason, and does not fail the run. A trailer only ever covers its own detector and
 * its own glob. A trailer that cannot be read, names an unknown detector, has a glob that does
 * not compile or gives no reason is itself a `bad-trailer` finding, which nothing acknowledges.
 */

/** The trailer key, as git matches it (case-insensitively). */
export const TRAILER_KEY = 'Diff-Guard';

/** One readable trailer. */
export interface Acknowledgement {
  readonly commit: string;
  readonly detector: DetectorId;
  readonly glob: string;
  readonly reason: string;
  readonly matches: (path: string) => boolean;
}

/** What a finding carries once trailers are applied. */
export interface JudgedFinding extends GuardFinding {
  /** The trailer that acknowledged it, or null when it still counts. */
  readonly acknowledged: { readonly commit: string; readonly reason: string } | null;
}

const RECORD = '\u001e';
const FIELD = '\u001f';

/**
 * The `git log` format {@link parseTrailers} reads: per commit a record separator, the sha,
 * then each `Diff-Guard` trailer (key and unfolded value, as the commit wrote them) after a unit
 * separator. The key stays in the output so a trailer with nothing after the colon is still
 * one entry, not the same as no trailer.
 */
export const TRAILER_FORMAT = `--format=%x1e%H%x1f%(trailers:key=${TRAILER_KEY},unfold,separator=%x1f)`;

const VALUE = /^(\S+)\s+(\S+):(.*)$/u;

function isDetector(id: string): id is DetectorId {
  return (DETECTOR_IDS as readonly string[]).includes(id);
}

function trailerProblem(commit: string, raw: string, message: string): GuardFinding {
  return {
    detector: BAD_TRAILER,
    file: null,
    line: null,
    text: `${TRAILER_KEY}: ${raw}`.trimEnd(),
    message,
    commit,
  };
}

/** Read one trailer value into an acknowledgement, or the finding that says why it cannot be. */
function readValue(commit: string, raw: string): Acknowledgement | GuardFinding {
  const value = raw.trim();
  if (value === '') {
    return trailerProblem(commit, value, 'is empty: nothing after the colon');
  }
  const parts = VALUE.exec(value);
  if (parts === null) {
    return trailerProblem(
      commit,
      value,
      `not in the form "${TRAILER_KEY}: <detector-id> <path-glob>: <reason>"`,
    );
  }
  const id = parts[1] ?? '';
  const glob = parts[2] ?? '';
  const reason = (parts[3] ?? '').trim();
  if (!isDetector(id)) {
    return trailerProblem(
      commit,
      value,
      `unknown detector "${id}" (one of ${DETECTOR_IDS.join(', ')})`,
    );
  }
  let matches: (path: string) => boolean;
  try {
    matches = compileGlob(glob);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return trailerProblem(commit, value, `the glob "${glob}" cannot be used: ${why}`);
  }
  if (reason === '') return trailerProblem(commit, value, 'gives no reason');
  return { commit, detector: id, glob, reason, matches };
}

/**
 * Parse `git log` output in {@link TRAILER_FORMAT} into the usable acknowledgements and the
 * trailers that are findings themselves. Throws on output that is not in that format.
 */
export function parseTrailers(output: string): {
  readonly acknowledgements: Acknowledgement[];
  readonly problems: GuardFinding[];
} {
  const acknowledgements: Acknowledgement[] = [];
  const problems: GuardFinding[] = [];
  const records = output.split(RECORD);
  if ((records.shift() ?? '').trim() !== '') {
    throw new Error('unreadable trailer output: text before the first commit');
  }
  for (const record of records) {
    const [commit = '', ...values] = record.replace(/\n+$/u, '').split(FIELD);
    if (!/^[0-9a-f]{40,64}$/u.test(commit)) {
      throw new Error(`unreadable trailer output: ${JSON.stringify(record.slice(0, 80))}`);
    }
    for (const entry of values) {
      if (entry.trim() === '') continue;
      // Everything after the key's colon (a key never holds one); git matched the key already.
      const value = entry.slice(entry.indexOf(':') + 1);
      const read = readValue(commit, value);
      if ('matches' in read) acknowledgements.push(read);
      else problems.push(read);
    }
  }
  return { acknowledgements, problems };
}

/**
 * Mark each finding acknowledged by the first trailer of the same detector whose glob matches
 * its file. A trailer never reaches past its own detector or glob, and a `bad-trailer`
 * finding is never acknowledged.
 */
export function applyAcknowledgements(
  findings: readonly GuardFinding[],
  acknowledgements: readonly Acknowledgement[],
): JudgedFinding[] {
  return findings.map((finding) => {
    const { file } = finding;
    const ack =
      finding.detector === BAD_TRAILER || file === null
        ? undefined
        : acknowledgements.find((a) => a.detector === finding.detector && a.matches(file));
    return {
      ...finding,
      acknowledged: ack === undefined ? null : { commit: ack.commit, reason: ack.reason },
    };
  });
}
