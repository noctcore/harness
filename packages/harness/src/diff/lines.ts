/** A line that a diff added (numbered in the new file) or removed (numbered in the old one). */
export interface DiffLine {
  readonly line: number;
  /** The line's text, without the leading `+` or `-`. */
  readonly text: string;
}

/**
 * One file of the diff. The list holds EVERY `diff --git` block, so a file with no
 * `---`/`+++` header is here too: a mode-only change (`chmod -x hook.sh`), a binary file
 * and an empty file added or deleted. Such a file has no `added`/`removed` lines and says
 * what it is through `binary`, `modeOnly` and `change`.
 */
export interface FileLines {
  /** The path in the new tree, or the old one for a deleted file. */
  readonly path: string;
  readonly change: 'added' | 'deleted' | 'modified';
  /** Git reports the file as binary: no lines are listed. */
  readonly binary: boolean;
  /** Only the file mode changed (`old mode`/`new mode`), with no content change. */
  readonly modeOnly: boolean;
  readonly added: DiffLine[];
  readonly removed: DiffLine[];
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;
const GIT_HEADER = 'diff --git ';

const ESCAPES: Readonly<Record<string, number>> = {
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

/** Undo git's C-style quoting of one path: `\"`, `\\`, `\t`, `\n` and `\303\251` octal bytes. */
function unquote(body: string): string {
  const bytes: number[] = [];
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
    const code = ESCAPES[body[i + 1] ?? ''];
    if (code === undefined) throw new Error(`unknown escape in a quoted diff path: ${body}`);
    bytes.push(code);
    i += 1;
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * The path of a `diff --git a/P b/P` line. The diff is read with `--no-renames` and
 * explicit `a/` `b/` prefixes, so both sides name the same path: a quoted header is cut at
 * the closing quote of the first path, an unquoted one by its length.
 */
function headerPath(rest: string): string {
  if (rest.startsWith('"')) {
    let end = 1;
    while (end < rest.length && rest[end] !== '"') end += rest[end] === '\\' ? 2 : 1;
    const first = unquote(rest.slice(1, end));
    if (end >= rest.length || !first.startsWith('a/')) {
      throw new Error(`unreadable diff header: ${GIT_HEADER}${rest}`);
    }
    return first.slice(2);
  }
  const length = (rest.length - 5) / 2;
  const first = rest.slice(0, 2 + length);
  if (
    !Number.isInteger(length) ||
    !first.startsWith('a/') ||
    rest.slice(3 + length) !== `b/${first.slice(2)}`
  ) {
    throw new Error(`unreadable diff header: ${GIT_HEADER}${rest}`);
  }
  return first.slice(2);
}

/**
 * Parse the output of `git diff --unified=0 --no-renames` into one entry per file, with the
 * added and removed lines and their line numbers (new file for an added line, old file for a
 * removed one). There are no context lines at `--unified=0`; a hunk that has one throws.
 *
 * The file comes from its `diff --git` line, never from `---`/`+++`. A hunk body is read by
 * the counts in its `@@` header, so a removed line whose text starts with `--` (it reads
 * `---...`) and an added one that starts with `++` (`+++...`) are body lines, never a header.
 */
export function parseUnifiedDiff(output: string): FileLines[] {
  const files: { -readonly [K in keyof FileLines]: FileLines[K] }[] = [];
  let current: (typeof files)[number] | null = null;
  let sawHunk = false;
  let sawModeLine = false;
  let oldLeft = 0;
  let newLeft = 0;
  let oldLine = 0;
  let newLine = 0;

  const finish = (): void => {
    if (current !== null) current.modeOnly = sawModeLine && !sawHunk && !current.binary;
  };

  for (const line of output.split('\n')) {
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith('\\')) continue; // "\ No newline at end of file"
      const text = line.slice(1);
      if (line[0] === '-' && oldLeft > 0) {
        current?.removed.push({ line: oldLine, text });
        oldLine += 1;
        oldLeft -= 1;
      } else if (line[0] === '+' && newLeft > 0) {
        current?.added.push({ line: newLine, text });
        newLine += 1;
        newLeft -= 1;
      } else {
        throw new Error(`unreadable diff line inside a hunk: ${JSON.stringify(line)}`);
      }
      continue;
    }

    if (line.startsWith(GIT_HEADER)) {
      finish();
      current = {
        path: headerPath(line.slice(GIT_HEADER.length)),
        change: 'modified',
        binary: false,
        modeOnly: false,
        added: [],
        removed: [],
      };
      files.push(current);
      sawHunk = false;
      sawModeLine = false;
    } else if (current === null) {
      // A hunk with no file to belong to would drop its lines unseen: refuse it.
      if (HUNK.test(line)) {
        throw new Error(`a hunk before any "diff --git" file header: ${JSON.stringify(line)}`);
      }
      continue;
    } else if (line.startsWith('new file mode ')) {
      current.change = 'added';
    } else if (line.startsWith('deleted file mode ')) {
      current.change = 'deleted';
    } else if (line.startsWith('old mode ') || line.startsWith('new mode ')) {
      sawModeLine = true;
    } else if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
      current.binary = true;
    } else {
      const hunk = HUNK.exec(line);
      if (hunk === null) continue;
      sawHunk = true;
      oldLine = Number(hunk[1]);
      oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
      newLine = Number(hunk[3]);
      newLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
      // With zero old lines the header's start is the line BEFORE the change.
      if (oldLeft === 0) oldLine += 1;
      if (newLeft === 0) newLine += 1;
    }
  }
  finish();
  return files;
}
