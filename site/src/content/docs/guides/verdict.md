---
title: Reviewer verdicts
description: Record a reviewer's VERDICT line pinned to the exact tree it read, and check before a merge that every required reviewer accepted this tree and not an earlier one.
---

A review verdict is only worth something for the code it read. `harness verdict` stores the
verdict of a reviewer together with the commit and a content fingerprint of the tree it judged, and
checks them again at merge time, so a branch that gained commits or edits after the review does not
pass on the old verdict.

## Record

```sh
harness verdict record --reviewer kirei-gate --model <id> --from review.txt
some-reviewer | harness verdict record --reviewer kirei-gate --from -
```

`record` reads the reviewer's output and takes its **last** line that is exactly `VERDICT: <TOKEN>`.
The match is strict: the token is upper case (letters, digits, underscore), trailing spaces are
ignored, and `VERDICT: merge` or `**VERDICT: MERGE**` is not a verdict. A line inside a code fence or a quote is not understood as such, so a reviewer
must end its output with the token line. Output without a verdict
line is an error: it exits 1 and writes nothing, it never defaults to a pass.

It writes `<dir>/<branch-segment>/<reviewer>.json`, replacing the reviewer's earlier record for that branch:

```json
{
  "schemaVersion": 1,
  "reviewer": "kirei-gate",
  "model": "<id>",
  "verdict": "MERGE",
  "commit": "<HEAD sha>",
  "fingerprint": "<sha256>",
  "base": "main",
  "recordedAt": "2026-12-12T10:00:00.000Z",
  "outputSha256": "<sha256 of the reviewer's output>"
}
```

The reviewer must be a plain name (letters, digits, dot, dash, underscore, at most 64 characters,
starting with a letter or digit); anything else, such as `../x` or a path, exits 2. Reviewer names are
case-insensitive: the file is named from the lower-cased name (`gate.json` for `Gate` and `gate`), the
record keeps the name as given, `check --require GATE` accepts a record written as `gate`, and recording
`Gate` after `gate` on the same branch replaces it on every file system. A record written by 0.11.1 under an upper-case reviewer file name
is not found on a case-sensitive file system (Linux); record it again. The branch name
is turned into one safe directory name: its unsafe characters become `-`, it is lower-cased, and a
12 digit hash of the exact name is always appended (`feat/x` becomes `feat-x-<hash>`). Two different
branch names never share a folder, not even `feat/x` and `feat-x-<hash>`, or two names that differ
only by case on a case-insensitive file system, and no branch name can write outside `<dir>`. The record is written to a
temporary file in the same directory and renamed, so a crash leaves no half file.

## Check

```sh
harness verdict check --require kirei-gate,security --json
```

For each required reviewer, from its record for the current branch:

| Status    | When                                                                                                                                                                                          |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `passed`  | The token is an accepting one and the record's `commit` and `fingerprint` both equal the current tree's.                                                                                      |
| `failed`  | The token is not accepting (`HOLD`, `FAIL`, ...), or the tree moved since (a new commit, or the same commit with other file content, including an untracked file), or the record is unusable. |
| `blocked` | There is no record, or no verdict directory is configured.                                                                                                                                    |

The exit code is `0` when every reviewer passed, `1` when one failed and `2` when one is blocked;
the worst wins, so blocked outranks failed. A usage error also exits 2. `--json` prints one
document with the overall status, the tree, and each reviewer's status and reason.

## Configuration

```json
{ "verdict": { "dir": ".verdicts", "accept": ["MERGE", "PASS"] } }
```

in `.noctcore/harness.json`. `dir` is relative to the repository root and `--dir` overrides it (a
relative `--dir` is relative to the current directory). A `dir` from the manifest must resolve inside
the repository and be a folder inside it: an absolute path or one with `..` is reported blocked as outside
the repository, and `"."` (the root itself) is blocked as the repository root; a `--dir` flag may point anywhere. Without either, `record` is a usage error
and `check` reports every reviewer blocked. `accept` lists the tokens that pass; the default is
`MERGE` and `PASS`. Note that `--dir` here names the verdict directory, not the repository: use
`--repo <path>` to fingerprint another directory.

Keep the verdict directory gitignored. The fingerprint covers every file git lists, so a record
that git can see would change the fingerprint of the tree it judges.

## The fingerprint

`treeFingerprint(cwd)` from `@noctcore/harness/verdict` returns `{ commit, fingerprint }`. The
fingerprint is a sha256 over `path`, a NUL, the sha256 of the file's content and a NUL, for every
tracked and every untracked, not ignored file (`git ls-files -c -o --exclude-standard`), in path
order. Entries that are not regular files, or vanish between the listing and the read, are skipped.
The commit is `git rev-parse HEAD` (`unknown` when that fails) and is reported beside the
fingerprint, not hashed into it.

The module also exports `parseVerdict`, `judgeReviewer`, `exitCodeFor`, `recordPath`, `readRecord`
and `loadVerdictConfig`, so a merge step in code can use the same pieces. It makes no network call.
