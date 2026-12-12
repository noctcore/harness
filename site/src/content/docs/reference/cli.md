---
title: CLI
description: Every harness command, flag and exit code.
---

The package installs one bin, `harness`. Run it with `npx harness` when the package is installed,
or `npx --yes @noctcore/harness@<version>` when it is not.

```
harness [check] [options]      Run the checks declared in .noctcore/harness.json
harness lint-meta [options]    Run the portable lint-meta rules from the enumerated registry
harness catalog [options]      Write the registry's rule catalog (Markdown), or --check it
harness precompress <dir> [options]
                               Write the .br copies a server's brotli_static sends, or --check them
harness ci affected-base ...   Decide the base a CI run diffs against, before any install
harness release-notes <command> ...
                               Version, render, release and check changesets release notes
harness diff budget --base <ref> [options]
                               Fail a branch whose diff is over its changed-lines or files budget
harness diff guard --base <ref> [options]
                               Fail a branch that skips tests, guts assertions, adds suppressions
                               or edits a protected gate path
harness verdict <record|check> ...
                               Reviewer verdicts pinned to the tree they judged
```

`check` is the default command, so `npx harness` alone runs the checks.

## Options

| Option | Commands | What it does |
|---|---|---|
| `--dir <path>` | all | The directory to operate in. Default: the current directory. Other paths are relative to it. |
| `--manifest <path>` | `check` | The manifest to read, relative to `--dir`. Default `.noctcore/harness.json`. A named manifest that is missing or unparseable fails the run. |
| `--registry <path>` | `lint-meta`, `catalog` | The registry to load, relative to `--dir`. Default: the first of `.noctcore/lint-meta/registry.mts`, `.ts`, `.js` that exists. A named registry that is missing fails the run. |
| `--out <path>` | `catalog` | The catalog file, relative to `--dir`. Default `RULES.md` beside the registry. |
| `--check` | `catalog`, `precompress` | `catalog`: write nothing; exit 1 with a diff when the committed catalog is stale or missing. `precompress`: write nothing; exit 1 when a `.br` copy is missing, does not decode to its file or stands for nothing, or when no file is eligible. |
| `--never <path>` | `precompress` | A path under `<dir>` that never gets a copy (a file the server rewrites at start). Repeatable. |
| `--min-length <n>` | `precompress` | Files shorter than `n` bytes get no copy. Default 20, nginx's default `gzip_min_length`. |
| `--json` | `check` | Print the result as one JSON document on stdout; the command echo moves to stderr. |
| `--version`, `-v` | | Print the runner version. |
| `--help`, `-h` | | Print the help. |

Flags with a value also accept `--flag=value`.

The defaults fall back to the pre-0.6 `.nightcore/` location when only the old file exists, with a
deprecation warning on stderr, and fail the run when both exist. See
[Moving from .nightcore](/harness/guides/manifest-and-runner/#moving-from-nightcore).

## `harness ci affected-base`

`ci` takes its own flags, after the command: `--workflow <file>` (required), `--workspace-root`,
`--dir`, `--base-var`, `--flag-var`, `--flag-value`, `--base-output`, `--flag-output`,
`--from-output`, `--to-output` and `--timeout-ms`. It exits 0 whenever it wrote a decision (every
failure is a full run with the reason printed) and 2 on a usage error. It and `release-notes` are the
only commands that make a network call. See [CI helpers](/harness/guides/ci-helpers/#before-any-install).

## `harness release-notes`

`release-notes` takes a command of its own: `version`, `render [<version or run>] [--out <file>]`,
`release [--recover]`, `check`, `backfill [--from <version>] [--offline]` or `changelog [--check]`,
plus `--dir` and `--config <path>` (default `.noctcore/release-notes.json`). It exits 0 when done, 1
on a failure and 2 on a usage error. Like `ci`, it is its own bundle: `version`, `release` and
`backfill` may call the GitHub API and npm, with a timeout; `render`, `check` and `changelog` never
do. See [Release notes](/harness/guides/release-notes/).

## `harness diff budget`

`diff budget` measures the branch (the merge base of `--base <ref>` and `HEAD`, up to `HEAD`)
against the `diff.budget` key of the first committed manifest that has one: the merge base
(`budgetSource: "merge-base"`), then the tip of the `--base` ref (`"base"`, a branch forked before
the budget landed), then `HEAD` (`"head"`, first adoption only); never the working tree. It requires
`--base <ref>` and never reads `diff.base`, and takes `--max-lines <n>` and `--max-files <n>` (both
override the manifest), `--json` and `--dir`. It exits
0 within budget (equal to a limit passes), 1 over budget and 2 when blocked: no `--base`, no budget
configured, a bad ref or no merge base, a git older than 2.40, an unreadable manifest (a default manifest under both `.noctcore/` and `.nightcore/`, or a newer `schemaVersion`, is blocked here, not exit 1 as it is for `check`), or a usage error. It always reads the default manifest: `--manifest` is not accepted. It makes no network call. See
[Diff budget](/harness/guides/diff-budget/).

## `harness diff guard`

`diff guard` reads the same range and reports four detectors: `focus-or-skip`, `new-suppression`,
`gate-config` and `assertion-gutting`, plus `bad-trailer` for a `Diff-Guard` trailer it cannot use.
It requires `--base <ref>` and never reads `diff.base` (a branch could point that at `HEAD`), and takes `--json` and `--dir`. It exits 0 when every finding
is acknowledged by a `Diff-Guard: <detector-id> <path-glob>: <reason>` trailer (or there is none), 1
on any unacknowledged finding, and 2 when blocked: no `--base`, a bad ref or no merge base, a git
older than 2.40 or another git failure, an unreadable manifest or `diff.guard`, or a usage error
(`--max-lines` and `--max-files` belong to `diff budget`). It makes no network call. See
[Diff guard](/harness/guides/diff-guard/).

## `harness verdict`

`verdict record --reviewer <name> [--model <id>] [--base <ref>] --from <file|->` stores the last
`VERDICT: <TOKEN>` line of a reviewer's output with the commit and content fingerprint of the tree;
`verdict check --require <name>[,<name>...] [--json]` passes only when each required reviewer's
record accepts and still matches the tree. Here `--dir` names the verdict directory (default
`verdict.dir` in the manifest) and `--repo` the repository. It exits 0 when done or all passed, 1
on a missing token, a write failure or a failed reviewer, and 2 on a usage error or a blocked
reviewer. It makes no network call. See [Reviewer verdicts](/harness/guides/verdict/).

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Every check or rule passed, or nothing is configured to enforce. |
| `1` | A check failed, a rule reported a critical violation or threw, a manifest or registry named with a flag was unusable, a default file exists under both `.noctcore/` and `.nightcore/`, the manifest requires a newer runner, `catalog --check` found the catalog stale, or `precompress` had nothing to write or its `--check` found a problem, or `diff budget` found the diff over budget, or `diff guard` found an unacknowledged finding (a both-manifests conflict is `2` for `diff budget` and `diff guard`, see above). |
| `2` | A usage error, such as an unknown command, `precompress` without a directory, a `--min-length` that is not a whole number, a `diff budget` that is blocked (no base ref, no budget configured, a bad ref, no merge base), or a `diff guard` that is blocked (no base ref, a bad ref, no merge base, a git failure). |

Scripts built on `@noctcore/harness/pinned-tools` use their own codes through `exitCodeFor`: `0`
passed, `1` failed, `2` blocked. See [Pinned tools](/harness/guides/pinned-tools/#routes-and-verdicts).

## Requirements

Node 22 or later. Node 22.18 or later to load a TypeScript registry (`.mts` or `.ts`), which uses
Node's own type stripping.
