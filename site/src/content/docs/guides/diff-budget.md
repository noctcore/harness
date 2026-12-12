---
title: Diff budget
description: Park a branch that grew far past its task. Measure its diff against a limit on changed lines and changed files, with generated files and lockfiles reported but not counted, and a result that is blocked, never passed, when nothing is configured.
---

A lane (a person or an agent) that grows far past its task is a scoping problem, not a defect. It
should be parked for a person, not reviewed and auto-fixed. `harness diff budget` measures the
branch against a budget you commit, so any CI or merge script can gate on it.

```sh
harness diff budget --base origin/main
```

`--base` is required. Without it the run is `blocked` (exit 2): `diff.base` in the manifest is never
read, because the branch being measured could set it to `HEAD` and leave an empty range.

## What it measures

The range is `git merge-base <base> HEAD` up to `HEAD`, read with `git diff --numstat --no-renames`:

- **Changed lines** are additions plus deletions.
- **One row is one file.** With renames off, a rename is a delete plus an add, so it counts twice.
- **A binary file** counts one file and zero lines.
- **Excluded files** match an `exclude` glob and are listed, not counted.

Equal to a limit passes; one over fails.

The branch cannot change how it is measured: attributes are read from the merge-base tree
(`git --attr-source`, git 2.40 or newer), so a `* -diff` in the branch's own `.gitattributes`
does not turn text files into zero-line binaries, and diff or textconv drivers, `diff.noprefix` and
`diff.relative` from the config are ignored.

## Configuring it

The limits live under `diff` in `.noctcore/harness.json`:

```json
{
  "diff": {
    "budget": {
      "maxChangedLines": 800,
      "maxChangedFiles": 40,
      "exclude": [
        "pnpm-lock.yaml",
        "**/routeTree.gen.ts",
        "apps/api/src/@generated/**"
      ]
    }
  }
}
```

`--max-lines` and `--max-files` override the manifest for one run. A limit left out is no limit on
that axis, but at least one must be set.

The branch cannot change its own budget. `diff.budget` (the limits and `exclude`) is read from the
manifest **committed at the merge base**, never from the working tree or the branch's own commits:
a branch that raises its limits, adds an `exclude`, or edits the manifest without committing is
still measured against the budget at its fork point. When that exists it applies as is, even when
it is older and looser than the base branch's current one: a budget change takes effect for the
branches that start after it lands on the base branch.

The budget is read from the first of three committed manifests that has a `diff.budget`:

1. **The merge base** (`budgetSource: "merge-base"`).
2. **The tip of the `--base` ref** (`"base"`), when the branch forked before the budget landed.
   The branch cannot edit that commit either.
3. **`HEAD`** (`"head"`), only when neither has a `diff.budget`: first adoption.

An invalid manifest at the source being read is `blocked`; it is never skipped for the next one.
`--json` reports the source as `budgetSource`, and the text report has a line naming it. A run with
`budgetSource: "head"` trusts the branch, so run it together with
[`harness diff guard`](/harness/guides/diff-guard/), whose `gate-config` detector flags the
manifest edit, and once a budget is committed on the base branch have CI reject a `"head"` result.
`diff.base` is still accepted so older manifests load, but nothing reads it.

`exclude` globs are repo-relative with `/` separators and anchored at the repo root: `*` stays
inside one path segment, `?` is one character, a `**` segment matches any number of folders
(including none), and `{a,b}` alternates. `pnpm-lock.yaml` matches only the root lockfile; write
`**/pnpm-lock.yaml` for any depth. They match paths as strings, so a deleted lockfile is excluded
too.

## The result

| Status | Exit | When |
|---|---|---|
| `passed` | `0` | Within every limit. |
| `failed` | `1` | Over a limit. The reason names which one. |
| `blocked` | `2` | No budget configured, no `--base`, a bad ref, no merge base (a shallow clone), a git older than 2.40, an unreadable or malformed manifest at the commit it reads, a manifest with a newer `schemaVersion`, or a usage error. |

A budget that is not configured is `blocked`, never a silent pass: a skipped check proves nothing.

`--json` prints one document:

```json
{
  "status": "failed",
  "base": "origin/main",
  "mergeBase": "3f2a...",
  "head": "9c1d...",
  "budgetSource": "merge-base",
  "totals": { "lines": 1204, "files": 12 },
  "limits": { "maxChangedLines": 800, "maxChangedFiles": 40 },
  "excluded": [{ "path": "pnpm-lock.yaml", "added": 900, "removed": 12, "lines": 912, "binary": false }],
  "files": [{ "path": "src/big.ts", "added": 700, "removed": 100, "lines": 800, "binary": false }],
  "reasons": ["1204 changed lines exceed the limit of 800"]
}
```

`files` holds the counted files, most changed lines first; `excluded` the ones that matched a glob.
A blocked run has empty lists and its reason in `reasons`.

In CI, fetch enough history for the merge base (`fetch-depth: 0`, or fetch the base branch); a
shallow clone without it is `blocked`.
