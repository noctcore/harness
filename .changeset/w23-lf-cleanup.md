---
'@noctcore/harness': patch
---

Fix leftovers in `harness verdict` and `harness diff guard`: record folders are now `<branch>-<hash>`, and guard `.if` and alias checks need a test API receiver.

`verdict record` names each branch folder as its cleaned, lower-cased name plus a 12 digit hash of the exact name, so two different branch names (including ones that differ only by case) never share a record file. Records written by 0.11.0 sit under the old folder names and are not found; record the verdicts again, no migration is needed because none are in use yet. A manifest `verdict.dir` of `.` is now reported as the repository root itself, not as outside the repository.

`diff guard` still flags every `.only(`, `.skip(` and `.todo(` call on any receiver, but flags `.if(`, `.skipIf(`, `.runIf(`, a non-call bracket form and an end-of-line alias only on a test API receiver, so `config.if(`, `obj['skip']` and `x = opts.only,` are no longer findings. A bare `Diff-Guard:` trailer with nothing after the colon is now a `bad-trailer` finding, and `diff.guard.protected` globs and paths are compared in Unicode NFC. The `diff budget` and `diff guard` guides document the trailer format, `git mv` of a test file, the JS and TS scope of `new-suppression`, and that `diff budget` reads its limits from the branch it measures.
