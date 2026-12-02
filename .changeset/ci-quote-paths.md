---
'@noctcore/harness': patch
---

`affectedBaseFrom` quotes each changed path it names in a full-run reason as a JSON string, so a
file name with a newline (a fork's pull request can add one) cannot start a new log line that a CI
runner reads as a workflow command. `harness ci affected-base` also escapes any CR or LF in a
printed line, and refuses a `GITHUB_REPOSITORY` with a `.` or `..` segment, which would point the
token-bearing request at another API path.
