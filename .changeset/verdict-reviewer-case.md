---
'@noctcore/harness': patch
---

Treat verdict reviewer names as case-insensitive so `Gate` and `gate` share one record file on every OS.

The record file is named from the lower-cased reviewer, `check --require` matches the record's reviewer ignoring case, and the record keeps the name as given.

A record written by 0.11.1 under an upper-case reviewer file name is not found on a case-sensitive file system (Linux); record it again.
