---
title: Diff guard
description: Catch a branch that turns a red gate green without fixing anything. Flag focused or skipped tests, gutted assertions, new suppressions and edits to the gate's own config, with a commit trailer to acknowledge the legitimate ones.
---

An agent (or a person in a hurry) optimizes for "done". A focused or skipped test, a deleted
assertion, a new `@ts-ignore` or an edit to the gate's own config each turn a red gate green
without fixing anything. A reviewer catches some of it; `harness diff guard` catches the common
forms of it from the diff alone, the same way on every run. It is a tripwire, not a proof: see
[What it does not catch](#what-it-does-not-catch).

```sh
harness diff guard --base origin/main
```

`--base` is required. The guard never reads `diff.base` from the manifest: the manifest belongs to
the branch being judged, which could set `"base": "HEAD"` and leave an empty range with nothing to
find. Without `--base` the run is `blocked` (exit 2). `harness diff budget` still uses `diff.base`
when `--base` is not given.

## What it reads

The range is the same as the [diff budget](/harness/guides/diff-budget/): `git merge-base <base>
HEAD` up to `HEAD`, read with `git diff --unified=0 --no-renames --text`, attributes from the
merge-base tree (git 2.40 or newer) and no diff or textconv driver from the config. `--text` lists
the lines of every file, so a NUL byte (which makes git call a file binary and print no lines)
cannot hide a test or source file; the guard still asks `git diff --numstat` which files are
binary, for the `gate-config` message. A rename is a delete plus an add. Hunks are read by the counts in their `@@` header, so a body line whose text starts with
`--` or `++` (it reads `---` or `+++` in the patch) is never taken for a file header.

Only **added** lines are findings, except for `assertion-gutting`, which weighs a test file's
removed lines against its added ones. A line that only **moved** inside a file (removed and added
again with exactly the same text, indentation included) cancels out and is not a finding. A
suppression moved to another file is a finding in the new file.

## The detectors

### `focus-or-skip`

An added `.only(`, `.skip(`, `.todo(`, `.only.each`, `.skip.each`, `.skipIf(`, `.runIf(`, `.if(`,
`xit(`, `xdescribe(`, `xtest(`, `fit(` or `fdescribe(` in a **test file**, the bracket forms
`['only']`, `["skip"]` and `` [`todo`] ``, a line that ends in `.only`, `.skip` or `.todo`,
optionally followed by `;` or `,` (the `(` on the next line, or an alias such as
`const f = it.only;`), and a call split as `it.` at the end of one added line and `only(`,
`skip(` or `todo(` at the start of the next. `xit(` and the others need a non-identifier before
them, so `process.exit(` is not a finding.

The call forms (`.only(`, `.skip(`, `.todo(`, `.only.each`, `.skip.each` and the bracket calls
`x['only'](`) are flagged on **any receiver**: `tap.only(`, `QUnit.skip(` and `this.skip()` count
too, because a guard prefers a false positive (which a trailer acknowledges) to a miss. The forms
that are plain code far more often are flagged only when the receiver is a test API: `it`, `test`,
`describe`, `suite`, `context` or `bench` (with an `x` or `f` prefix on the first five), followed by
any chain such as `test.concurrent.skipIf(c)`. They are `.if(`, `.skipIf(` and `.runIf(`, a bracket
form that is not a call, and the alias that ends a line. So `config.if(`, `obj['skip']` as data and
`x = opts.only,` are not findings, while `it.skipIf(c)(` and `const f = it.only;` are. The test API receivers also include `tap`, `tape`, `specify` and `QUnit`, each optionally behind
`vi.`, `vitest.`, `jest.`, `global.`, `globalThis.` or `Deno.`. A call whose last line is `).skip;`
(for example `describe.each(rows)(` then `'n',` then `).skip;` on the next lines) is not
recognized as an alias, because the line holds no receiver.

### `new-suppression`

An added `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, `eslint-disable` (any form, including
`-next-line`), `as any`, the angle-bracket cast `<any>`, or coverage-ignore pragma (`istanbul ignore`, `c8 ignore`, `v8 ignore`,
`node:coverage ignore` or `disable`) in a **source file that is not a test file**. Source files
are `**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}` and `**/*.{vue,svelte,astro}` by default, so a guide
that writes `@ts-ignore` in prose is not a finding.

### `gate-config`

**Any** change under a protected path: an edit, an addition, a deletion, a binary file, or a
mode-only change such as `chmod -x` on a hook. `.noctcore` and `.noctcore/**` (and the same for the
legacy config folder the runner still reads) are always protected; `diff.guard.protected` adds
more. The folder entry itself is protected, so a branch that adds `.noctcore` as a symlink to some
other folder is a finding. Protected paths match **case-insensitively**, so `.NOCTCORE/harness.json`
(the same folder on a case-insensitive file system) is a finding too. The finding is for the whole
file, so its `line` is null.

### `assertion-gutting`

Two cases:

- A **changed** test file (not added, not deleted) whose removed lines hold more assertion lines
  than its added lines. An assertion line is one that contains `expect(`, `expect.`, `assert`,
  `toThrow` or `.should`, plus anything in `diff.guard.assertions`. A marker that starts with a
  letter needs a non-identifier before it, so `reassert` is not `assert`. The first removed
  assertion line is the finding's `text`, and its `line` is that line's number in the old file.
- A **deleted** test file whose source file still exists at HEAD. The source of a test file is found
  by its name: `a.test.ts` and `a.spec.ts` stand for `a.ts`; `x/__tests__/a.ts` and
  `x/__tests__/a.test.ts` for `x/a.ts`; `a_test.go` for `a.go`; `test_a.py` and `a_test.py` for
  `a.py`. A test file named any other way maps to nothing, so its deletion is not a finding. A test
  deleted together with its source is not a finding either. This is a whole-file finding (`line`
  is null). A `git mv` of such a test reads as a delete plus an add, so moving a test whose source
  stays is a finding as well: acknowledge it with a trailer.

### Test files

Test files are `**/*.test.*`, `**/*.spec.*`, `**/__tests__/**`, `**/*_test.go`, `**/test_*.py` and
`**/*_test.py`, plus `diff.guard.testFiles`.

## Configuring it

The guard works with no configuration. To widen it, add lists under `diff.guard` in
`.noctcore/harness.json`:

```json
{
  "diff": {
    "guard": {
      "protected": ["tools/verify/**", "eslint.config.*", ".github/workflows/**"],
      "testFiles": ["e2e/**/*.ts"],
      "sourceFiles": ["**/*.py"],
      "assertions": ["t.is(", "assertEquals"]
    }
  }
}
```

Every list **adds** to the defaults; none can remove one. Globs are the same as the budget's
(repo-relative, anchored at the root, `*`, `?`, `**`, `{a,b}`), and a glob that cannot be compiled
makes the run `blocked`.

The config is read from the branch being judged, as committed at HEAD (`git cat-file blob
HEAD:.noctcore/harness.json`, falling back to the legacy path the way the manifest loader does),
never from the working tree: an uncommitted edit and a symlinked config folder change nothing. A
branch could weaken `diff.guard` in its own committed manifest, but the manifest is under
`.noctcore/` and the range comes from the `--base` you pass, never from that manifest, so the edit
is always inside the range and is a `gate-config` finding of its own. The run fails until a
trailer acknowledges it.

`diff.guard.protected` globs and the changed paths are compared after Unicode normalization to NFC
(a path git holds decomposed still meets a glob written composed) and after lower-casing. Full
Unicode case folding is not done: a pair that differs only by a special case mapping (such as `ß`
and `SS`) is not treated as equal.

## Acknowledging a finding

Some findings are the task: a test deleted with its feature, a gate change that was asked for. Any
commit in the range acknowledges them with a trailer in its last paragraph:

```
feat(api): drop the legacy export

Diff-Guard: assertion-gutting src/export/**: the legacy export and its tests are removed
Diff-Guard: gate-config .noctcore/harness.json: the export check goes with it
```

The form is `Diff-Guard: <detector-id> <path-glob>: <reason>`. The glob is the second word, up to
the last `:` in that word, so it cannot hold a space (match one with `?` or `*`).

What the reader accepts, exactly: the key `Diff-Guard` (git matches it case-insensitively), a
colon, then the value. In the value, the detector id (lower case, as listed above), then one or
more spaces or tabs, then the glob, then the `:` directly after the glob with no space before it,
then the reason, which may hold colons and spaces and must not be blank. `glob:reason` with no
space after the colon is fine; `glob : reason` is not (the glob would end at the space and there
is no colon after it). A value folded over several lines is unfolded first. A trailer with
nothing after the colon is a `bad-trailer` finding. Only the last paragraph of a commit message
holds trailers; a `Diff-Guard:` line elsewhere is plain text and is ignored.

A trailer acknowledges only findings
of **its own detector** whose file **matches its glob**: a `gate-config` trailer never covers a
`focus-or-skip` finding, and `src/**` never covers `.noctcore/harness.json`. An acknowledged finding
is still reported, with the commit and the reason, and does not fail the run.

A trailer that cannot be used is a finding itself, with the detector `bad-trailer`, and nothing can
acknowledge it:

- it has nothing after the colon (a bare `Diff-Guard:`), or no reason (`Diff-Guard: gate-config .noctcore/**:`);
- its detector is not one of the four ids;
- its glob cannot be compiled (`src/{a`);
- it is not in the form above.

## What it does not catch

The guard reads a diff by pattern and by count. It does not run or understand the tests, so it
misses, among others:

- **Count-neutral gutting.** `expect(x).toBe(1)` rewritten as `expect(x)`, or a real assertion
  replaced with `expect(true).toBe(true)`, keeps the count of assertion lines.
- **Test files with no mapped source.** A deleted or renamed test whose name maps to no source file
  (an end-to-end spec, a test named differently from what it tests) is not a finding.
- **Aliased focus.** `const f = it.only` or `const f = it.only;` is caught on that line, since it
  ends in `.only`. The call `f('x', ...)` is never a finding. An alias whose `.only` does not end
  its line (`{ f: it.only, g: 1 }`) is not caught, and neither is one imported from another file.
- **A moved test file.** `git mv` of a test file reads as a delete plus an add (renames are never
  followed), so it can fire `assertion-gutting`: the deleted file counts as deleted while its
  source stays, and the added copy is new. Acknowledge it with a `Diff-Guard: assertion-gutting
  <path-glob>: <reason>` trailer.
- **Other languages.** `new-suppression` covers the JavaScript and TypeScript family only (the
  source globs above): a `# noqa`, `# type: ignore` or `//nolint` in Python or Go is not a finding
  unless a project lists the files in `diff.guard.sourceFiles`, and even then only the patterns
  above are matched.
- **Moved suppressions.** A suppression comment removed and added again with the same text in the
  same file is a move, even if it now suppresses a different line. A cast split as `as` and `any` on
  two lines is not matched either.
- **Wide acknowledgements.** A trailer with a `**` glob acknowledges every finding of its detector.
  It stays visible in the history and in every report, but the guard does not refuse it.

Treat a pass as "none of the known shortcuts", not as "the tests are as strong as before".

## The result

| Status | Exit | When |
|---|---|---|
| `passed` | `0` | No finding, or every finding acknowledged. |
| `failed` | `1` | At least one unacknowledged finding. |
| `blocked` | `2` | No `--base`, a bad ref, no merge base (a shallow clone), a git older than 2.40 or any other git failure, an unreadable or malformed manifest or `diff.guard`, a manifest with a newer `schemaVersion`, or a usage error. |

The human report lists the findings grouped by detector, each with `file:line`, the message, the
offending line and, when acknowledged, the commit and reason. `--json` prints one document:

```json
{
  "status": "failed",
  "base": "origin/main",
  "mergeBase": "3f2a...",
  "head": "9c1d...",
  "findings": [
    {
      "detector": "focus-or-skip",
      "file": "src/add.test.ts",
      "line": 3,
      "text": "it.only('adds', () => {",
      "message": "a focused, skipped or todo test",
      "acknowledged": null
    },
    {
      "detector": "gate-config",
      "file": ".noctcore/harness.json",
      "line": null,
      "text": null,
      "message": "protected path: changed",
      "acknowledged": { "commit": "9c1d...", "reason": "the task adds a check" }
    }
  ],
  "reasons": ["1 unacknowledged finding"]
}
```

A `bad-trailer` finding has `file: null` and a `commit` field naming the commit that carries it. A
blocked run has an empty `findings` list and its reason in `reasons`. Every git call goes through an
argument list, with `--end-of-options` before the base ref; the guard makes no network call.
