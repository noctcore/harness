---
'@noctcore/harness': minor
---

Add `harness diff budget`, which fails a branch whose diff is over a limit on changed lines or changed files.

Behaviour change: nothing runs unless you call it. It measures the merge base of `--base` and HEAD with renames read as a delete plus an add, counts a binary file as one file and no lines, and reports files that match `diff.budget.exclude` without counting them. It exits 0 (equal to a limit passes), 1 (over) or 2 (blocked: no budget configured, a bad ref or no merge base, an unreadable manifest). It needs git 2.40 or newer, reads attributes from the merge-base tree, and makes no network call.

Action needed: to gate a branch, set `diff.budget` (`maxChangedLines`, `maxChangedFiles`, `exclude`) and optionally `diff.base` in `.noctcore/harness.json`, then run `harness diff budget --base <ref>`.

Docs: /guides/diff-budget/
