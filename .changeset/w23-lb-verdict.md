---
'@noctcore/harness': minor
---

Add `harness verdict record` and `check`, and `@noctcore/harness/verdict` with `treeFingerprint`, to pin reviewer verdicts to the tree they judged.

Behaviour change: nothing runs unless you call it. `record` stores the last `VERDICT: <TOKEN>` line of a reviewer's output with the commit and a content fingerprint of the tree. `check --require a,b` passes only when each required reviewer accepted this exact tree; a rejected or stale verdict is failed (exit 1) and a missing one is blocked (exit 2). It makes no network call.

Action needed: to use it, set `verdict.dir` (a gitignored folder) and optionally `verdict.accept` in `.noctcore/harness.json`, or pass `--dir`, then run `harness verdict record` after a review and `harness verdict check` before a merge.

Docs: /guides/verdict/
