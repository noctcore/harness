/**
 * Reads the verdict token out of a reviewer's output. Strict on purpose: a line
 * is a verdict only when it is exactly `VERDICT: <TOKEN>` with an upper-case
 * token (letters, digits and underscores), optionally followed by trailing
 * whitespace. `VERDICT: merge`, `**VERDICT: MERGE**` and a line with leading
 * text are not verdicts. The LAST matching line wins, so a reviewer that quotes
 * an earlier verdict and then concludes differently is read by its conclusion.
 */
const VERDICT_LINE = /^VERDICT: ([A-Z][A-Z0-9_]*)\s*$/u;

/** The token of the last verdict line, or `null` when there is none. */
export function parseVerdict(output: string): string | null {
  let token: string | null = null;
  for (const line of output.split(/\r?\n/u)) {
    const match = VERDICT_LINE.exec(line);
    if (match?.[1] !== undefined) token = match[1];
  }
  return token;
}
