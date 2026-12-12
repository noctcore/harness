/** One file of a `git diff --numstat` run. */
export interface NumstatRow {
  readonly path: string;
  readonly added: number;
  readonly removed: number;
  /** Git printed `-` for both counts: the file is binary. */
  readonly binary: boolean;
}

/**
 * Parse `git diff --numstat -z --no-renames`: records of `added TAB removed TAB path NUL`,
 * `-` for both counts on a binary file. With `-z` a path is never quoted, so a path with
 * a tab, a newline or non-ASCII survives. Throws on a record it cannot read, so a changed
 * git format reds the command instead of undercounting.
 */
export function parseNumstat(output: string): NumstatRow[] {
  const rows: NumstatRow[] = [];
  for (const record of output.split('\0')) {
    if (record === '') continue;
    const first = record.indexOf('\t');
    const second = first === -1 ? -1 : record.indexOf('\t', first + 1);
    if (second === -1) throw new Error(`unreadable numstat record: ${JSON.stringify(record)}`);
    const added = record.slice(0, first);
    const removed = record.slice(first + 1, second);
    const path = record.slice(second + 1);
    if (path === '') throw new Error(`numstat record with no path: ${JSON.stringify(record)}`);
    if (added === '-' && removed === '-') {
      rows.push({ path, added: 0, removed: 0, binary: true });
      continue;
    }
    if (!/^\d+$/u.test(added) || !/^\d+$/u.test(removed)) {
      throw new Error(`unreadable numstat counts: ${JSON.stringify(record)}`);
    }
    rows.push({ path, added: Number(added), removed: Number(removed), binary: false });
  }
  return rows;
}
