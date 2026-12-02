# @noctcore/harness-mutation

## 0.2.0

### Minor Changes

- [#45](https://github.com/noctcore/harness/pull/45) [`b9efb07`](https://github.com/noctcore/harness/commit/b9efb07f7da50a6025ed0aa1a213e9e4c74310ca) Thanks [@Shironex](https://github.com/Shironex)! - Stop Stryker's whole process tree on a signal, and make ledger review dates visible to the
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

## 0.1.0

### Minor Changes

- [#26](https://github.com/noctcore/harness/pull/26) [`ed03731`](https://github.com/noctcore/harness/commit/ed037316a6a8601fbaf5643fcd412bb7dad98858) Thanks [@Shironex](https://github.com/Shironex)! - New package: a mutation-testing gate over Stryker (an optional peer dependency, never imported).
  `runMutation` runs a whole-package check held to a score baseline that may only rise (a drop past
  the tolerance fails, a rise past the margin fails until recorded) or a changed-line check that fails
  any surviving mutant on the lines a branch changed. Accepted mutants go in a ledger with a reason
  and a review date, and an entry fails once that date has passed. `nodeMutationDeps` holds the real
  I/O and `finishVerdict` the verdict line and exit code. Every app-specific value is an option.
