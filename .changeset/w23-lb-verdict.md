---
'@noctcore/harness': minor
---

Add `harness verdict record` and `harness verdict check`, and the `@noctcore/harness/verdict` subpath with `treeFingerprint`. `record` stores the last `VERDICT: <TOKEN>` line of a reviewer's output with the commit and content fingerprint of the tree it judged; `check --require a,b` passes only when each required reviewer accepted this exact tree, and reports a rejected, stale or missing verdict as failed or blocked (exit 1 or 2).
