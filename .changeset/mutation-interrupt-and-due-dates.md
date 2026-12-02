---
'@noctcore/harness-mutation': minor
---

Stop Stryker's whole process tree on a signal, and make ledger review dates visible to the
due-date scan.

- An interrupt (SIGINT, SIGTERM or SIGHUP) now ends everything Stryker started, not only Stryker:
  the child leads its own process group on POSIX, which is signalled and then waited for (SIGKILL
  after a 5 second grace period), and on Windows `taskkill /pid <pid> /t /f` ends the tree after the
  grace period. The run is a blocked verdict, `<checkId>: blocked (interrupted by SIGINT)`
  (`verdict.interrupted` names the signal). `finishVerdict(checkId, verdict, { exitOnInterrupt: true })`
  exits 128 plus the signal number instead of 2. A Stryker that ended on its own has its leftover
  workers stopped too. `spawnStryker` takes an options object (`spawn`, `host`, `signals`, `graceMs`,
  `note`) for tests, and the new `stopTree`, `killTreePlan` and `treeSpawnOptions` are exported.
- `ledgerDueEntries(text, ledgerFile?)` turns a mutation ledger's text into due entries (`source`,
  a `<file> <mutator> -> <replacement>` key, `due`) and problems, the same shape as the harness
  `collectDueEntries` result. A malformed entry or an unreadable ledger is reported, never skipped.
