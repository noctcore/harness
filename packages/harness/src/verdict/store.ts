/** The file side of the verdict store: an atomic write and a tolerant read. */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { RecordLookup } from './check.js';
import { type IVerdictRecord, recordProblem } from './record.js';

/** Write `content` to `file` through a temp name in the same directory, then rename. */
export function writeAtomic(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  try {
    writeFileSync(temp, content, 'utf8');
    renameSync(temp, file);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
}

/** Read one record file; a missing file is `missing`, a broken one `unreadable`. */
export function readRecord(file: string): RecordLookup {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'unreadable', reason: 'it cannot be read' };
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { kind: 'unreadable', reason: 'it is not valid JSON' };
  }
  const problem = recordProblem(value);
  if (problem !== null) return { kind: 'unreadable', reason: problem };
  return { kind: 'record', record: value as IVerdictRecord };
}
