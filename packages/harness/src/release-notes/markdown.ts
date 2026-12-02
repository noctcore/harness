/*
 * Inline Markdown to HTML for one line of release notes (an entry summary),
 * with no dependency. It covers what a summary uses: code spans, links,
 * autolinks, strong, emphasis, strikethrough and backslash escapes. Nothing is
 * passed through: raw HTML in the source becomes escaped text, and a link
 * keeps its target only when it is http(s), mailto, a root-relative path or a
 * fragment; any other link is rendered as its text.
 *
 * Block Markdown (paragraphs, lists, code blocks, tables) is left to the docs
 * site's own Markdown renderer.
 */

const SAFE_HREF = /^(?:https?:\/\/|mailto:|\/(?!\/)|#)/iu;
const PUNCTUATION = /[!-/:-@[-`{-~]/u;

/** Escapes text for HTML content and attribute values. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;');
}

/** Starts a labelled paragraph ("the hooks now run ...") with a capital letter. */
export function capitalise(source: string): string {
  return source.replace(/^[a-z]/u, (letter) => letter.toUpperCase());
}

function isSpace(char: string | undefined): boolean {
  return char === undefined || /\s/u.test(char);
}

function isWordChar(char: string | undefined): boolean {
  return char !== undefined && /[\p{L}\p{N}]/u.test(char);
}

/** The code span starting at `index` (a backtick run), or null when the run is never closed. */
function codeSpan(source: string, index: number): { html: string; end: number } | null {
  let run = 0;
  while (source[index + run] === '`') run += 1;
  const fence = '`'.repeat(run);
  let search = index + run;
  while (search < source.length) {
    const close = source.indexOf(fence, search);
    if (close < 0) return null;
    let after = close + run;
    if (source[after] === '`') {
      while (source[after] === '`') after += 1;
      search = after;
      continue;
    }
    let content = source.slice(index + run, close).replace(/\n/gu, ' ');
    if (
      content.length > 1 &&
      content.startsWith(' ') &&
      content.endsWith(' ') &&
      content.trim() !== ''
    ) {
      content = content.slice(1, -1);
    }
    return { html: `<code>${escapeHtml(content)}</code>`, end: after };
  }
  return null;
}

/** The index of the `]` that closes the bracket opened at `open`, skipping code spans and escapes. */
function closingBracket(source: string, open: number): number {
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (char === '`') {
      const span = codeSpan(source, index);
      if (span !== null) {
        index = span.end - 1;
        continue;
      }
    }
    if (char === '[') depth += 1;
    if (char === ']') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/** A blank character; past the end of the text is not one. */
const isBlank = (char: string | undefined): boolean => char !== undefined && /\s/u.test(char);
const isDestinationChar = (char: string | undefined): boolean =>
  char !== undefined && !isBlank(char) && !'()<>'.includes(char);

/**
 * The `(destination "title")` part of a link at the start of `source`: the
 * destination as written and the length it takes, or null. A scan, so no input
 * makes it slow. The destination is `<...>` (no `<`, `>` or newline inside) or
 * a run without spaces, `<` or `>` whose parentheses nest one deep; the title,
 * after a space, is `"..."`, `'...'` or `(...)`.
 */
function linkTarget(source: string): { destination: string; length: number } | null {
  if (source[0] !== '(') return null;
  let at = 1;
  while (isBlank(source[at])) at += 1;
  const start = at;
  if (source[at] === '<') {
    at += 1;
    while (at < source.length && !'<>\n'.includes(source[at] ?? '')) at += 1;
    if (source[at] !== '>') return null;
    at += 1;
  } else {
    while (isDestinationChar(source[at])) at += 1;
    while (source[at] === '(') {
      let inner = at + 1;
      while (isDestinationChar(source[inner])) inner += 1;
      if (source[inner] !== ')') return null;
      at = inner + 1;
      while (isDestinationChar(source[at])) at += 1;
    }
  }
  const destination = source.slice(start, at);
  const spaced = at;
  while (isBlank(source[at])) at += 1;
  if (source[at] !== ')' && at > spaced) {
    const opener = source[at] ?? '';
    const closer = opener === '(' ? ')' : opener;
    if (opener === '"' || opener === "'" || opener === '(') {
      const end = source.indexOf(closer, at + 1);
      if (end < 0) return null;
      at = end + 1;
      while (isBlank(source[at])) at += 1;
    }
  }
  if (source[at] !== ')') return null;
  return { destination, length: at + 1 };
}

/** A link `[text](destination "title")` at `index`, or null. */
function link(source: string, index: number): { html: string; end: number } | null {
  const close = closingBracket(source, index);
  if (close < 0 || source[close + 1] !== '(') return null;
  const target = linkTarget(source.slice(close + 1));
  if (target === null) return null;
  const href = target.destination.replace(/^<(.*)>$/u, '$1');
  const text = renderInline(source.slice(index + 1, close));
  const end = close + 1 + target.length;
  if (!SAFE_HREF.test(href)) return { html: text, end };
  return { html: `<a href="${escapeHtml(href)}">${text}</a>`, end };
}

/** Whether `at` falls inside a code span that opens at or after `from`. */
function insideCodeSpan(source: string, from: number, at: number): boolean {
  for (let index = source.indexOf('`', from); index >= 0 && index < at;) {
    const span = codeSpan(source, index);
    if (span === null) {
      index = source.indexOf('`', index + 1);
      continue;
    }
    if (span.end > at) return true;
    index = source.indexOf('`', span.end);
  }
  return false;
}

/** A delimiter run of `*`, `_` or `~` at `index` that can open emphasis, and where it closes. */
function emphasis(source: string, index: number): { html: string; end: number } | null {
  const char = source[index] ?? '';
  let run = 0;
  while (source[index + run] === char) run += 1;
  const size = char === '~' ? 2 : Math.min(run, 2);
  if (char === '~' && run !== 2) return null;
  const before = source[index - 1];
  const after = source[index + size];
  if (isSpace(after)) return null;
  if (char === '_' && isWordChar(before)) return null;
  const marker = char.repeat(size);
  for (
    let close = source.indexOf(marker, index + size + 1);
    close >= 0;
    close = source.indexOf(marker, close + 1)
  ) {
    const prev = source[close - 1];
    const next = source[close + size];
    if (isSpace(prev) || prev === '\\') continue;
    if (next === char && char !== '~') continue;
    if (char === '_' && isWordChar(next)) continue;
    if (source[close - 1] === char && close - 1 >= index + size && char !== '~') continue;
    if (insideCodeSpan(source, index + size, close)) continue;
    const inner = source.slice(index + size, close);
    const tag = char === '~' ? 'del' : size === 2 ? 'strong' : 'em';
    return { html: `<${tag}>${renderInline(inner)}</${tag}>`, end: close + size };
  }
  return null;
}

/** One line of Markdown to inline HTML, without a paragraph around it. */
export function renderInline(source: string): string {
  let html = '';
  let index = 0;
  while (index < source.length) {
    const char = source[index] ?? '';
    if (char === '\\' && PUNCTUATION.test(source[index + 1] ?? '')) {
      html += escapeHtml(source[index + 1] ?? '');
      index += 2;
      continue;
    }
    if (char === '`') {
      const span = codeSpan(source, index);
      if (span !== null) {
        html += span.html;
        index = span.end;
        continue;
      }
      let run = 0;
      while (source[index + run] === '`') run += 1;
      html += '`'.repeat(run);
      index += run;
      continue;
    }
    if (char === '<') {
      const auto = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/iu.exec(source.slice(index));
      if (auto !== null) {
        const href = auto[1] ?? '';
        html += `<a href="${escapeHtml(href)}">${escapeHtml(href.replace(/^mailto:/iu, ''))}</a>`;
        index += auto[0].length;
        continue;
      }
    }
    if (char === '[') {
      const found = link(source, index);
      if (found !== null) {
        html += found.html;
        index = found.end;
        continue;
      }
    }
    if (char === '*' || char === '_' || char === '~') {
      const found = emphasis(source, index);
      if (found !== null) {
        html += found.html;
        index = found.end;
        continue;
      }
      let run = 0;
      while (source[index + run] === char) run += 1;
      html += char.repeat(run);
      index += run;
      continue;
    }
    html += escapeHtml(char);
    index += 1;
  }
  return html;
}
