---
'@noctcore/harness': minor
---

`harness diff budget` now requires `--base` and reads its budget from the manifest committed at the merge base, so a branch cannot loosen it.

Behaviour change: without `--base` the run is blocked (exit 2), and `diff.base` is never read (the key still loads). `diff.budget` (limits and `exclude`) comes from the manifest committed at the merge base, never the working tree or the branch's own commits; an older, looser budget at the fork point is used as is. When the merge base has no `diff.budget` (a branch forked before the budget landed), the manifest committed at the tip of the `--base` ref is read; only when that has none either (first adoption) is the manifest committed at HEAD read. The result reports which one as `budgetSource` (`merge-base`, `base` or `head`) and in a line of the text report. An invalid manifest at the source it reads is blocked, never skipped.

Action needed: pass `--base <ref>` on every `harness diff budget` call that relied on `diff.base`, land a budget change on the base branch before the branches it should apply to, and once a budget is committed, have CI reject a result with `budgetSource: "head"`.

Docs: /guides/diff-budget/
