---
'@noctcore/harness': minor
---

`harness diff budget` now requires `--base` and reads its budget from the manifest committed at the merge base, so a branch cannot loosen it.

Behaviour change: without `--base` the run is blocked (exit 2), and `diff.base` is never read (the key still loads). `diff.budget` (limits and `exclude`) comes from the manifest committed at the merge base, never the working tree or the branch's own commits. Only when the merge base has no `diff.budget` (first adoption) is the manifest committed at HEAD read; the result reports which one as `budgetSource` (`merge-base` or `head`) and in a line of the text report. An invalid manifest at the commit it reads is still blocked.

Action needed: pass `--base <ref>` on every `harness diff budget` call that relied on `diff.base`, and land a budget change on the base branch before the branches it should apply to.

Docs: /guides/diff-budget/
