---
title: Diff guard
description: Catch a branch that turns a red gate green without fixing anything. Flag focused or skipped tests, gutted assertions, new suppressions and edits to the gate's own config, with a commit trailer to acknowledge the legitimate ones.
---

An agent (or a person in a hurry) optimizes for "done". A focused or skipped test, a deleted
assertion, a new `@ts-ignore` or an edit to the gate's own config each turn a red gate green
without fixing anything. A reviewer catches some of it; `harness diff guard` catches it every time,
from the diff alone.

```sh
harness diff guard --base origin/main
```

## What it reads

The range is the same as the [diff budget](/harness/guides/diff-budget/): `git merge-base <base>
HEAD` up to `HEAD`, read with `git diff --unified=0 --no-renames`, attributes from the merge-base
tree (git 2.40 or newer) and no diff or textconv driver from the config. A rename is a delete plus
an add. Hunks are read by the counts in their `@@` header, so a body line whose text starts with
`--` or `++` (it reads `---` or `+++` in the patch) is never taken for a file header.

Only **added** lines are findings, except for `assertion-gutting`, which weighs a test file's
removed lines against its added ones. A line that only **moved** inside a file (removed and added
again with exactly the same text, indentation included) cancels out and is not a finding. A
suppression moved to another file is a finding in the new file.

## The detectors

### `focus-or-skip`

An added `.only(`, `.skip(`, `.todo(`, `.only.each`, `.skip.each`, `xit(`, `xdescribe(`, `xtest(`,
`fit(` or `fdescribe(` in a **test file**. `xit(` and the others need a non-identifier before
them, so `process.exit(` is not a finding.

### `new-suppression`

An added `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, `eslint-disable` (any form, including
`-next-line`), `as any`, or coverage-ignore pragma (`istanbul ignore`, `c8 ignore`, `v8 ignore`,
`node:coverage ignore` or `disable`) in a **source file that is not a test file**. Source files
are `**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}` and `**/*.{vue,svelte,astro}` by default, so a guide
that writes `@ts-ignore` in prose is not a finding.

### `gate-config`

**Any** change under a protected path: an edit, an addition, a deletion, a binary file, or a
mode-only change such as `chmod -x` on a hook. `.noctcore/**` (and the legacy config folder the
runner still reads) is always protected; `diff.guard.protected` adds more. The finding is for the
whole file, so its `line` is null.

### `assertion-gutting`

Two cases, both whole-file findings:

- A **changed** test file (not added, not deleted) whose removed lines hold more assertion lines
  than its added lines. An assertion line is one that contains `expect(`, `expect.`, `assert`,
  `toThrow` or `.should`, plus anything in `diff.guard.assertions`. A marker that starts with a
  letter needs a non-identifier before it, so `reassert` is not `assert`. The first removed
  assertion line is the finding's `text`.
- A **deleted** test file whose source file still exists at HEAD. The source of a test file is found
  by its name: `a.test.ts` and `a.spec.ts` stand for `a.ts`; `x/__tests__/a.ts` and
  `x/__tests__/a.test.ts` for `x/a.ts`; `a_test.go` for `a.go`; `test_a.py` and `a_test.py` for
  `a.py`. A test file named any other way maps to nothing, so its deletion is not a finding. A test
  deleted together with its source is not a finding either.

### Test files

Test files are `**/*.test.*`, `**/*.spec.*`, `**/__tests__/**`, `**/*_test.go`, `**/test_*.py` and
`**/*_test.py`, plus `diff.guard.testFiles`.

## Configuring it

The guard works with no configuration. To widen it, add lists under `diff.guard` in
`.noctcore/harness.json`:

```json
{
  "diff": {
    "base": "origin/main",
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

The config is read from the branch being judged. A branch could weaken `diff.guard` in its own
manifest, but the manifest is under `.noctcore/`, so that edit is a `gate-config` finding of its
own and the run fails until someone acknowledges it.

## Acknowledging a finding

Some findings are the task: a test deleted with its feature, a gate change that was asked for. Any
commit in the range acknowledges them with a trailer in its last paragraph:

```
feat(api): drop the legacy export

Diff-Guard: assertion-gutting src/export/**: the legacy export and its tests are removed
Diff-Guard: gate-config .noctcore/harness.json: the export check goes with it
```

The form is `Diff-Guard: <detector-id> <path-glob>: <reason>`. A trailer acknowledges only findings
of **its own detector** whose file **matches its glob**: a `gate-config` trailer never covers a
`focus-or-skip` finding, and `src/**` never covers `.noctcore/harness.json`. An acknowledged finding
is still reported, with the commit and the reason, and does not fail the run.

A trailer that cannot be used is a finding itself, with the detector `bad-trailer`, and nothing can
acknowledge it:

- it has no reason (`Diff-Guard: gate-config .noctcore/**:`);
- its detector is not one of the four ids;
- its glob cannot be compiled (`src/{a`);
- it is not in the form above.

## The result

| Status | Exit | When |
|---|---|---|
| `passed` | `0` | No finding, or every finding acknowledged. |
| `failed` | `1` | At least one unacknowledged finding. |
| `blocked` | `2` | No base ref, a bad ref, no merge base (a shallow clone), a git older than 2.40 or any other git failure, an unreadable or malformed manifest or `diff.guard`, a manifest with a newer `schemaVersion`, or a usage error. |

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
