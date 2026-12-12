/** A line that a diff added (numbered in the new file) or removed (numbered in the old one). */
export interface DiffLine {
  readonly line: number;
  /** The line's text, without the leading `+` or `-`. */
  readonly text: string;
}

/** The added and removed lines of one file. A binary file or a mode-only change has none. */
export interface FileLines {
  /** The path in the new tree, or the old one for a deleted file. */
  readonly path: string;
  readonly added: DiffLine[];
  readonly removed: DiffLine[];
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;

/** Undo git's C-style quoting of a path (`"a/we\"ird"`), when it had to quote one. */
function unquote(raw: string): string {
  if (!(raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2)) return raw;
  const bytes: number[] = [];
  const body = raw.slice(1, -1);
  const escapes: Record<string, number> = {
    a: 7,
    b: 8,
    f: 12,
    n: 10,
    r: 13,
    t: 9,
    v: 11,
    '"': 34,
    '\\': 92,
  };
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i] ?? '';
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'));
      continue;
    }
    const octal = /^[0-7]{3}/u.exec(body.slice(i + 1));
    if (octal !== null) {
      bytes.push(Number.parseInt(octal[0], 8));
      i += 3;
      continue;
    }
    const next = body[i + 1] ?? '';
    bytes.push(escapes[next] ?? next.charCodeAt(0));
    i += 1;
  }
  return Buffer.from(bytes).toString('utf8');
}

/** The path a `--- a/x` or `+++ b/x` header names, or null for `/dev/null`. */
function headerPath(header: string, prefix: 'a/' | 'b/'): string | null {
  // Git appends a TAB after a path that contains a space.
  const raw = header.replace(/\t$/u, '');
  const value = unquote(raw);
  if (value === '/dev/null') return null;
  return value.startsWith(prefix) ? value.slice(prefix.length) : value;
}

/**
 * Parse the output of `git diff --unified=0 --no-renames` into the added and removed
 * lines of each file, with their line numbers (new file for an added line, old file for a
 * removed one).
 *
 * A file header (`--- a/x`, `+++ b/y`) is only read BEFORE a file's first hunk. Inside a
 * hunk the header's counts say exactly how many body lines follow, so a removed line whose
 * text starts with `--` (it reads `---...`) and an added one that starts with `++`
 * (`+++...`) are body lines, never a new file.
 */
export function parseUnifiedDiff(output: string): FileLines[] {
  const files: FileLines[] = [];
  const lines = output.split('\n');
  let current: FileLines | null = null;
  let oldPath: string | null = null;
  let inHeader = false;
  let oldLeft = 0;
  let newLeft = 0;
  let oldLine = 0;
  let newLine = 0;

  for (const line of lines) {
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith('\\')) continue; // "\ No newline at end of file"
      const sign = line[0];
      const text = line.slice(1);
      if (sign === '-' && oldLeft > 0) {
        current?.removed.push({ line: oldLine, text });
        oldLine += 1;
        oldLeft -= 1;
      } else if (sign === '+' && newLeft > 0) {
        current?.added.push({ line: newLine, text });
        newLine += 1;
        newLeft -= 1;
      } else if (sign === ' ') {
        oldLine += 1;
        newLine += 1;
        oldLeft = Math.max(0, oldLeft - 1);
        newLeft = Math.max(0, newLeft - 1);
      } else {
        throw new Error(`unreadable diff line inside a hunk: ${JSON.stringify(line)}`);
      }
      continue;
    }

    if (line.startsWith('diff --git ')) {
      current = null;
      oldPath = null;
      inHeader = true;
      continue;
    }
    if (!inHeader) continue;
    if (line.startsWith('--- ')) {
      oldPath = headerPath(line.slice(4), 'a/');
      continue;
    }
    if (line.startsWith('+++ ')) {
      const path = headerPath(line.slice(4), 'b/') ?? oldPath;
      if (path === null) throw new Error('a diff file header names no path');
      current = { path, added: [], removed: [] };
      files.push(current);
      continue;
    }
    const hunk = HUNK.exec(line);
    if (hunk !== null) {
      if (current === null) throw new Error(`a hunk before any file header: ${line}`);
      oldLine = Number(hunk[1]);
      oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
      newLine = Number(hunk[3]);
      newLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
      // With zero old lines the header's start is the line BEFORE the change.
      if (oldLeft === 0) oldLine += 1;
      if (newLeft === 0) newLine += 1;
    }
  }
  return files;
}
