/*
 * From a changeset to a release notes entry: the entry format, its check, and
 * the grouping rules. Pure: no files, no environment, no network.
 *
 * The entry format: the first paragraph is a one-line summary. Optional
 * paragraphs start with `Behaviour change:`, `Action needed:` or `Docs:` (a
 * path on the docs site). Every other paragraph is the entry's full text.
 */
import type {
  Bump,
  Changeset,
  ChangesetRelease,
  Entry,
  EntryFields,
  Kind,
  Origin,
} from './types.js';

/** The longest summary the format check accepts. */
export const SUMMARY_MAX = 200;

/** Sections in the order the notes show them. */
export const KINDS: readonly Kind[] = ['behaviour', 'new', 'fix', 'docs'];

export const KIND_HEADINGS: Readonly<Record<Kind, string>> = {
  behaviour: 'Behaviour changes and actions needed',
  new: 'New',
  fix: 'Fixes',
  docs: 'Docs',
};

type Field = 'behaviourChange' | 'actionNeeded' | 'docs';

/** The labels a new changeset may use, exactly as written, and the field each fills. */
const LABELS: ReadonlyMap<string, Field> = new Map([
  ['Behaviour change', 'behaviourChange'],
  ['Action needed', 'actionNeeded'],
  ['Docs', 'docs'],
]);

/**
 * Every spelling that means one of those fields, keyed in lower case with one
 * space: the format's own, and those older changesets or a slip would use.
 * History reads them all; a new changeset is refused for any but the exact one.
 */
const FIELD_BY_NAME: ReadonlyMap<string, Field> = new Map([
  ['behaviour change', 'behaviourChange'],
  ['behavior change', 'behaviourChange'],
  ['breaking change', 'behaviourChange'],
  ['action needed', 'actionNeeded'],
  ['upgrade note', 'actionNeeded'],
  ['docs', 'docs'],
]);

/** A paragraph that leads with one or two words and a colon reads as a label. A URL (`https://`) does not. */
const PLAIN_LEAD = /^([A-Za-z]+(?:[ \t]+[A-Za-z]+)?)[ \t]*:(?!\/\/)/u;
/** The same in bold: `**Note:**`, `**Note**:`, `**Note.**`. */
const BOLD_LEAD = /^\*\*([A-Za-z]+(?:[ \t]+[A-Za-z]+)?)[ \t]*(?:[:.]\*\*|\*\*[ \t]*[:.])/u;
/**
 * A known label written loosely: after leading spaces, in italics or bold, or
 * ended by a period or a dash instead of a colon (`Behaviour change.`,
 * ` *Action needed:*`, `Breaking change - `). Only the known names count, so a
 * sentence such as `Fixed. Then ...` is not taken for a label.
 */
const LOOSE_LEAD =
  /^[ \t]*(?:\*\*|__|\*|_)?[ \t]*([A-Za-z]+(?:[ \t]+[A-Za-z]+)?)[ \t]*(?:\*\*|__|\*|_)?[ \t]*(?::(?!\/\/)|\.(?=[\s*_]|$)|(?:--?|–|—)(?=[ \t*_]|$))(?:\*\*|__|\*|_)?/u;
/** The one form a new changeset may use: the exact label, a colon, one space, text. */
const EXACT_LABEL = /^(Behaviour change|Action needed|Docs): \S/u;
const SITE_PATH = /^\/[\w\-./#~%]*$/u;
const BUMPS: readonly Bump[] = ['patch', 'minor', 'major'];

/**
 * Splits Markdown into paragraphs on blank lines, keeping a fenced code block
 * (which may hold blank lines) in one piece. CRLF reads like LF.
 */
export function splitParagraphs(text: string): string[] {
  const paragraphs: string[] = [];
  let current: string[] = [];
  let fence: string | null = null;
  for (const line of text.replace(/\r\n?/gu, '\n').split('\n')) {
    const marker = /^\s*(```+|~~~+)/u.exec(line);
    if (marker) {
      const run = marker[1] ?? '';
      if (fence === null) fence = run;
      else if (run.startsWith(fence)) fence = null;
    }
    if (fence === null && line.trim() === '') {
      if (current.length > 0) paragraphs.push(current.join('\n'));
      current = [];
    } else current.push(line);
  }
  if (current.length > 0) paragraphs.push(current.join('\n'));
  return paragraphs.map((paragraph) => paragraph.trimEnd()).filter((p) => p.trim() !== '');
}

/**
 * The first sentence of a paragraph: up to the first full stop, question mark
 * or exclamation mark that ends a sentence, outside code spans. A stop ends a
 * sentence when whitespace and a capital letter, a code span, a link or the
 * end of the text follow it, and it does not close an abbreviation such as
 * `e.g.`.
 */
export function firstSentence(paragraph: string): string {
  const text = paragraph.replace(/\s+/gu, ' ').trim();
  let inCode = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '`') inCode = !inCode;
    if (inCode || (char !== '.' && char !== '?' && char !== '!')) continue;
    const rest = text.slice(index + 1);
    if (rest === '') return text;
    if (!/^ [A-Z`*[]/u.test(rest)) continue;
    if (/\b(?:e\.g|i\.e|etc|vs|cf)\.$/iu.test(text.slice(0, index + 1))) continue;
    return text.slice(0, index + 1);
  }
  return text;
}

interface Label {
  readonly name: string;
  readonly field: Field | undefined;
  readonly exact: boolean;
  readonly rest: string;
}

function readLabel(paragraph: string): Label | null {
  const strictMatch = PLAIN_LEAD.exec(paragraph) ?? BOLD_LEAD.exec(paragraph);
  const looseMatch = strictMatch === null ? LOOSE_LEAD.exec(paragraph) : null;
  const match = strictMatch ?? looseMatch;
  if (match === null) return null;
  const name = match[1] ?? '';
  const field = FIELD_BY_NAME.get(name.toLowerCase().replace(/\s+/gu, ' '));
  if (looseMatch !== null && field === undefined) return null;
  return {
    name,
    field,
    exact: EXACT_LABEL.test(paragraph),
    rest: paragraph.slice(match[0].length),
  };
}

function normaliseDocs(value: string, site: string): string | null {
  let path = value.trim().replace(/^`(.*)`$/u, '$1');
  if (site !== '' && path.startsWith(site)) path = path.slice(site.length);
  return SITE_PATH.test(path) ? path : null;
}

export interface ParseOptions {
  /**
   * The format check for a new changeset: report every way the body departs
   * from the format. Off, history is read tolerantly: an older changeset with
   * no one-line summary gets its first sentence as the summary and keeps its
   * whole first paragraph in the body, and every known label spelling is read.
   */
  readonly strict?: boolean;
  /** The docs site; a `Docs:` link to it is reduced to its path. */
  readonly site?: string;
}

export interface ParsedBody {
  readonly fields: EntryFields;
  /** Empty unless `strict`. */
  readonly problems: readonly string[];
}

/** Parses a changeset body (the text after the front matter). */
export function parseEntryBody(body: string, options: ParseOptions = {}): ParsedBody {
  const strict = options.strict === true;
  const site = options.site ?? '';
  const problems: string[] = [];
  const found: { behaviourChange: string[]; actionNeeded: string[]; docs: string | null } = {
    behaviourChange: [],
    actionNeeded: [],
    docs: null,
  };
  const rest: string[] = [];

  splitParagraphs(body).forEach((paragraph, index) => {
    const label = readLabel(paragraph);
    if (strict && label && index === 0) {
      problems.push('the summary must come first, before any labeled paragraph');
    }
    if (strict && label && !label.exact) {
      const canonical = [...LABELS].find(([, field]) => field === label.field)?.[0];
      problems.push(
        canonical === undefined
          ? `unknown label "${label.name}:"; use Behaviour change:, Action needed: or Docs:, or reword the paragraph`
          : `write "${label.name}" as "${canonical}: " followed by its text on the same line, at the start of the paragraph`,
      );
    }
    const field = label && (!strict || label.exact) ? label.field : undefined;
    if (label === null || field === undefined) {
      rest.push(paragraph);
      return;
    }
    const text = label.rest.trim();
    if (field !== 'docs') {
      if (strict && found[field].length > 0) problems.push(`"${label.name}:" appears twice`);
      found[field].push(text);
      return;
    }
    const docs = normaliseDocs(text, site);
    if (strict && (docs === null || found.docs !== null)) {
      problems.push(
        docs === null
          ? `"Docs:" must be one site path such as /guides/getting-started/, not "${text}"`
          : '"Docs:" appears twice',
      );
    }
    if (docs === null || found.docs !== null) rest.push(paragraph);
    else found.docs = docs;
  });

  const [first = '', ...others] = rest;
  const oneLine = first !== '' && !first.includes('\n') && first.length <= SUMMARY_MAX;
  if (strict && first === '' && body.trim() !== '') problems.push('no summary paragraph');
  if (strict && first !== '' && !oneLine) {
    problems.push(
      `the first paragraph must be a one-line summary of at most ${SUMMARY_MAX} characters; put the detail in the paragraphs after it`,
    );
  }
  const summary = oneLine ? first.trim() : firstSentence(first);
  const bodyParagraphs = oneLine || summary === first.replace(/\s+/gu, ' ').trim() ? others : rest;

  return {
    fields: {
      summary,
      behaviourChange: found.behaviourChange.length > 0 ? found.behaviourChange.join('\n\n') : null,
      actionNeeded: found.actionNeeded.length > 0 ? found.actionNeeded.join('\n\n') : null,
      docs: found.docs,
      body: bodyParagraphs.join('\n\n'),
    },
    problems,
  };
}

/** The highest bump among a changeset's releases, or null when it names none. */
export function highestBump(releases: readonly ChangesetRelease[]): Bump | null {
  let best = -1;
  for (const { type } of releases) best = Math.max(best, BUMPS.indexOf(type as Bump));
  return best < 0 ? null : (BUMPS[best] ?? null);
}

/**
 * The section an entry goes in: a behaviour change, an action needed or a
 * major bump is "Behaviour changes and actions needed"; otherwise a minor is
 * "New", a patch is "Fixes", and an empty changeset with text is "Docs".
 */
export function classify(input: {
  readonly packages: readonly string[];
  readonly bump: Bump | null;
  readonly behaviourChange: string | null;
  readonly actionNeeded: string | null;
}): Kind {
  if (input.behaviourChange !== null || input.actionNeeded !== null || input.bump === 'major') {
    return 'behaviour';
  }
  if (input.packages.length === 0 || input.bump === null) return 'docs';
  return input.bump === 'minor' ? 'new' : 'fix';
}

/**
 * The entry for one changeset, or null for an empty changeset with no text
 * (it records nothing for readers).
 */
export function buildEntry(
  changeset: Changeset,
  origin: Partial<Origin> = {},
  options: ParseOptions = {},
): Entry | null {
  if (changeset.body.trim() === '') return null;
  const released = changeset.releases.filter((release) => release.type !== 'none');
  const packages = [...new Set(released.map((release) => release.name))].sort();
  const { fields } = parseEntryBody(changeset.body, options);
  const bump = highestBump(released);
  return {
    kind: classify({ packages, bump, ...fields }),
    packages,
    bump,
    summary: fields.summary,
    behaviourChange: fields.behaviourChange,
    actionNeeded: fields.actionNeeded,
    docs: fields.docs,
    body: fields.body,
    pr: origin.pr ?? null,
    issues: origin.issues ?? [],
    commit: origin.commit ?? null,
  };
}

/** Entries in section order; within a section the input order is kept. */
export function sortEntries(entries: readonly Entry[]): Entry[] {
  return KINDS.flatMap((kind) => entries.filter((entry) => entry.kind === kind));
}

/**
 * Everything wrong with a pending changeset, for the format check: the body
 * against the entry format, a package that is not one of `packages`, and a
 * changeset that releases a package but says nothing.
 */
export function changesetProblems(
  changeset: Changeset,
  options: { readonly packages: readonly string[]; readonly site: string },
): string[] {
  const problems: string[] = [];
  const known = new Set(options.packages);
  for (const release of changeset.releases) {
    if (!known.has(release.name)) {
      problems.push(
        `names "${release.name}", which is not a package this repository releases (${options.packages.join(', ')})`,
      );
    }
  }
  const named = changeset.releases.some((release) => release.type !== 'none');
  if (named && changeset.body.trim() === '') problems.push('names packages but has no text');
  problems.push(...parseEntryBody(changeset.body, { strict: true, site: options.site }).problems);
  return problems;
}
