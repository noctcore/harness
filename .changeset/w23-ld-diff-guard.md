---
'@noctcore/harness': minor
---

Add `harness diff guard`, which fails a branch that skips tests, guts assertions, adds suppressions or edits the gate's own config.

Behaviour change: nothing runs unless you call it. It reads the merge base of `--base` and HEAD and reports four detectors: `focus-or-skip` (an added `.only(`, `.skip(`, `xit(` and the like in a test file), `new-suppression` (an added TypeScript ignore directive, ESLint disable, `as any` or coverage-ignore pragma in a non-test source file), `gate-config` (any change under `.noctcore/**` or another protected path, mode-only and binary changes included) and `assertion-gutting` (a test file that removes more assertion lines than it adds, or a deleted test whose source still exists). A line only moved within a file is not a finding. It exits 0, 1 (any unacknowledged finding) or 2 (blocked: a bad ref, a git failure, an unreadable manifest), needs git 2.40 or newer and makes no network call. `diff budget` and the shared reader now also refuse a hunk that arrives before any file header.

Action needed: to gate a branch, run `harness diff guard --base <ref>`; widen it with `diff.guard` (`protected`, `testFiles`, `sourceFiles`, `assertions`, each adding to the defaults) in `.noctcore/harness.json`, and acknowledge a legitimate finding with a `Diff-Guard: <detector-id> <path-glob>: <reason>` commit trailer.

Docs: /guides/diff-guard/
