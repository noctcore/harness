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
    "base": "origin/main",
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

`diff.base` is the base ref used when `--base` is not given. `--max-lines` and `--max-files`
override the manifest for one run. A limit left out is no limit on that axis, but at least one must
be set.

`diff budget` reads its limits and `diff.base` from the manifest **of the branch it measures**, as
that branch has it at `HEAD`, so a branch can raise its own limits or point `diff.base` somewhere
that hides its changes. Always pass `--base` explicitly in CI, and run `harness diff budget` together
with [`harness diff guard`](/harness/guides/diff-guard/): its `gate-config` detector flags any edit
to `.noctcore/**`, so a branch that loosens its own budget fails the guard until the change is
acknowledged with a trailer.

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
| `blocked` | `2` | No budget configured, no base ref, a bad ref, no merge base (a shallow clone), a git older than 2.40, an unreadable or malformed manifest, a manifest with a newer `schemaVersion`, or a usage error. |

A budget that is not configured is `blocked`, never a silent pass: a skipped check proves nothing.

`--json` prints one document:

```json
{
  "status": "failed",
  "base": "origin/main",
  "mergeBase": "3f2a...",
  "head": "9c1d...",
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
