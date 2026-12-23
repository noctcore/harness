# `@noctcore/harness` — agent contract

The **portable Structure-Lock runner**. A thin, published CLI (`npx @noctcore/harness check`)
that enforces a repo's `.noctcore/harness.json` `checks[]` in any CI, with **no Nightcore
install**. This is `check` PR 1 of the portable-lock series (issue #134); it is a faithful Node
port of the in-process Rust runner in `apps/desktop/src-tauri/src/workflow/gauntlet_project/`
(`config.rs` = load + plan, `runner.rs` = execute).

## Hard constraints — read before editing

- **Plain Node ≥ 22 only.** This package is published and runs under plain `node` in strangers'
  CI. Use `node:*` builtins only (`node:fs`, `node:child_process`, `node:path`, `node:process`,
  `node:url`). **Never import `bun` / `bun:*` in `src/` (non-test) code** — the monorepo runs on
  Bun, but the shipped artifact must not. `src/*.test.ts` files DO use `bun:test` (the repo's
  node-package test runner); that is correct and required by `test-runner-segregation`.
- **Zero runtime dependencies.** No `dependencies` in `package.json`. The strongest supply-chain
  posture: nothing to audit, nothing to pin. `src/cli.node.test.ts` asserts that no built file
  (shared chunks included) imports `http`/`https`/`net`/`dns`/`tls`/`bun` or makes a `fetch()` call,
  except the two network entries below. Keep it green.
- **No network at run time.** The runner (`check`, `lint-meta`, `catalog`) and every library subpath
  read only what is committed in the target repo. No telemetry, no rule-fetching, no self-update.
  The ONE exception is `harness ci affected-base` (#35): `src/ci-cli.ts` is its own tsup entry
  (`dist/ci-cli.js`), which `cli.ts` loads by a computed `import()` only for the `ci` command, so no
  other bundle contains it. Its single request goes to `https://api.github.com` with a timeout and
  `redirect: 'error'`, the token in the `authorization` header only (never in a URL or a printed
  line, which are redacted). `cli.node.test.ts` pins all of that on the built file. The second is
  `harness release-notes`: `src/release-notes-cli.ts` (`dist/release-notes-cli.js`), loaded the same
  way only for `release-notes`. Its requests (`release-notes/github.ts`: the GitHub REST and GraphQL
  API, and npm's registry for the release step's recovery check) all carry `AbortSignal.timeout`
  and `redirect: 'error'`; `render`, `check` and `changelog` make none. Do not add a network call
  anywhere else, and do not import `ci/github-runs.ts` or `release-notes/github.ts` from any other
  module.
- **Own build.** This package ships its own `tsup` `dist` (unlike `@nightcore/engine`, which the
  root `tsc -b` builds). A `files: ["dist"]` allowlist + the `build` script are load-bearing.
- **Published to npm as `@noctcore/harness` (public), from `noctcore/harness`.** Releases go
  through changesets: a PR that changes this package carries a changeset, the release workflow
  opens a Version Packages PR, and merging that PR starts a `publish` job that waits for the
  owner's approval in the `release` environment, then publishes with npm trusted publishing (OIDC,
  no token). The package's trusted publisher on npmjs.com is bound to `noctcore/harness`,
  `release.yml` and that environment (the owner step in `RELEASING.md`). Nothing else publishes.
  The Nightcore desktop exporter pins a runner version (`PORTABLE_LOCK_RUNNER_VERSION`
  in the Nightcore repo) in the CI template it writes (`npx --yes @noctcore/harness@<version>
  check`); move that pin only after the version is on npm, or exported bundles red CI with an
  `npx` 404.
- **Node ≥ 22.18 for TypeScript registries.** `lint-meta` loads a `.ts` registry through Node's own
  (unflagged since 22.18) type stripping — the transpile seam for #325 deliberately lives HERE, in
  the published runner, because the Rust exporter must stay deterministic and transpiler-free. Do
  not add a bundled stripper: that would end the zero-runtime-dependency posture above.

## Behavior (parity target: the LIVE Rust runner)

- **FULL-RUN**, not stop-at-first: every enabled check with a command runs; every outcome is
  recorded. `passed` is false iff any check failed; `failedCheck` names the first failure. On
  failure the CLI prints a `fixInstruction` listing **all** failed checks. This matches the live
  `runner.rs` (its doc comment explains why a fix session should see the whole failure set) — the
  same rationale applies to a human reading CI. The Nightcore-only machinery (retry/flaky, the
  security no-retry exclusion, drift substrates, task verify-append) is intentionally **dropped**:
  it has no CI meaning. Statuses are only `passed` / `failed`.
- **Per-check timeout kept.** Honor `timeoutMs` when `> 0`, else 300000 ms (`DEFAULT_CHECK_TIMEOUT`).
  A timeout is a **failed** check (fail-closed — never a silent pass).
- **Check selection** (`plan_check` parity): a check runs iff `enabled !== false` AND `command` is a
  non-blank string. `kind: "shell"` is skipped (its execution is a deferred fast-follow). Any other
  kind (including an unknown/future one) with a command runs — the runner treats everything except
  `schemaVersion` as data.
- **opt-in-by-presence:** absent / unreadable / malformed-JSON / no-`checks`-array ⇒ exit 0. The one
  exception is an **explicitly named** path (`--manifest` / `--registry`, how an exported bundle
  points CI at its committed copy): that is **fail-closed** — a missing registry, or a missing /
  unparseable manifest, exits 1. Its *contents* stay data (a parseable manifest with no `checks` is
  still exit 0).
- **`schemaVersion` gate:** absent ⇒ 1; equal-or-lower MAJOR proceeds; a higher/unknown MAJOR reds
  the build (upgrade the runner) — the only field the runner interprets structurally.
- **Legibility:** every command is printed before it runs (stdout in the human path, stderr under
  `--json` so stdout stays a single parseable document).

## Layout

- `src/manifest.ts` — the port of `config.rs` (load + plan), pure over an injected `FileReader`.
- `src/run.ts` — the port of `runner.rs` (full-run execute + `fixInstruction`), pure over an
  injected `SpawnFn`.
- `src/cli.ts`: arg parse + subcommand dispatch (`check` [default], `lint-meta`, `catalog`, `precompress`, `ci`, `--json`,
  `--dir`, `--registry`, `--out`, `--check`, `--help`, `--version`). `runCli(argv, io)` is pure over an injected `CliIO`; the
  module self-invokes only as the `harness` bin (a symlink-safe entry check). `check` stays
  synchronous; `lint-meta` and `catalog` are async (bounded dynamic import), so `runCli` returns
  `number | Promise<number>` and the bin entry awaits it.
- `src/lint-meta/` — the ported, portable lint-meta engine (PR 2): the plain-Node `IMetaCtx`
  (`ctx.ts`; its `glob` is `glob.ts`: Node's `fs.globSync` under Node, and a walker with the same
  rules under Bun, whose `globSync` returns nothing for any dot-directory path such as
  `.github/workflows/*.yml`; `glob.test.ts` pins parity against real Node), the run loop + `[ERROR] <rule> (<file>):
  <message>` reporter (`run.ts`), the ratchet/baseline mechanism (`baseline.ts`), and the
  BOUNDED-EVAL registry loader (`registry.ts` — imports ONLY the enumerated
  `.noctcore/lint-meta/registry.{mts,ts,js}`, TypeScript first, never scan-and-imports any `.js`). A
  rule declares `run`, `runAsync`, or both (0.3.0); an object with neither is not a rule. A throwing
  rule, or a rejecting `runAsync`, is a critical failure (fail-safe) and never stops later rules.
  `catalog.ts` renders the registry's Markdown rule catalog (pure; the CLI owns I/O and `--check`).
  `create-fake-ctx.ts` is a test-only in-memory ctx
  (never bundled).
- `src/rules.ts` + `src/rules/`: the `@noctcore/harness/rules` subpath (0.4.0), generic,
  configurable lint-meta rule factories (`createXRule(options)`) a repo adds to its own registry.
  Every rule is strict (`ciCritical: true`, no `baseline`); repo-specific values (paths, package
  lists, exemptions with reasons) are options, never literals in the rule body; a config that would
  check nothing throws at creation. Rule ids are public API (`RULE_IDS`): renaming one is a breaking
  change. Tests write a throwaway repo per case (`src/rules/test-support.ts`, test-only) and run the
  rule over a real `createNodeCtx`. `node:*` builtins only, like everything else here.
- `src/pinned-tools.ts` + `src/pinned-tools/`: the `@noctcore/harness/pinned-tools` subpath.
  Runs a linter at exactly its pinned version (native, else its image by digest, else blocked, exit
  2) and installs pinned linux release assets after a sha256 check. Pure functions take their I/O as
  deps; `node.ts` holds the real ones. The default pins (`pins.ts`) are public API: moving one is a
  minor release. No network call here either: `nodeFetchDeps` takes `download` from the caller, and
  `cli.node.test.ts` scans the built entrypoint for `fetch(`.
- `src/ci.ts` + `src/ci/`: the `@noctcore/harness/ci` subpath. The affected base a CI run diffs
  against (`affected-base.ts`), the commitlint range and exemption plan (`commit-range.ts`,
  `commitlint.ts`), and the due-date check over dated ledgers (`due-dates.ts`, which reads trivy
  ignores through `pinned-tools/trivy.ts`). Pure over injected deps; `git.ts` holds the real ones.
  No network call in the subpath: the caller does the GitHub lookup and passes the result in.
  Workflows, job names, exempt shas and ledger paths are the consumer's, never literals here.
- `src/release-notes.ts` + `src/release-notes/`: `@noctcore/harness/release-notes`, release notes
  from changesets. `front-matter.ts` parses a changeset file the way `@changesets/parse` does (a
  differential test holds it to that); `entries.ts` is the entry format and its check;
  `data.ts` the two data shapes (`fixed` versions, `independent` runs); `render.ts` the release
  body, root changelog and package changelog lines; `release.ts` the release step's target and
  recovery decisions; `site.ts` the docs page's model and build check; `markdown.ts` the inline
  renderer; `repo.ts` the file and git side. No network: `origins.ts` takes a `GitHubApi`.
- `src/release-notes-cli.ts` + `src/release-notes/github.ts`: `harness release-notes`, the command
  over that subpath (`runReleaseNotesCli(argv, overrides)`, pure over an injected io).
  `src/changesets-changelog.ts` is the hook changesets loads (`@noctcore/harness/changesets-changelog`),
  reading the same configuration.
- `src/ci-cli.ts` + `src/ci/github-runs.ts`: `harness ci affected-base`, the ci helpers as a command
  a pipeline runs before any install (`npx --yes --ignore-scripts @noctcore/harness@<exact> ci
  affected-base --workflow ci.yml`). Reads the event from the env (falling back to the
  `GITHUB_EVENT_PATH` payload), looks up the last green push run, and appends the
  `affectedEnvLines` to `GITHUB_ENV` and base, flag, commit-from, commit-to to `GITHUB_OUTPUT`. The
  workflow, workspace roots and every variable and output name are flags. Every failure is a full
  run, printed, exit 0; only a usage error exits 2. `runCiCli(argv, overrides)` is pure over an
  injected `CiCliIO`.
- `src/web-budget.ts` + `src/web-budget/`: the `@noctcore/harness/web-budget` subpath. The
  defensive Vite manifest reader and chunk graph (`build-graph.ts`), route baselines
  (`route-budget.ts`), file budgets and a route's own chunks (`file-budget.ts`), dead dynamic
  imports (`dead-dynamic-imports.ts`), the nginx model (`nginx-conf.ts`, `served-encoding.ts`, fails
  closed on anything it cannot read), the brotli copies (`precompress.ts`; its options ride on the
  encoding as one serving profile, `harness precompress` is the CLI over it), source freshness
  (`freshness.ts`), the build loader (`web-build.ts`) and the script runner (`run-budget.ts`). Pure
  over injected deps; `node.ts` holds the real ones. Limits, paths and the server configuration are
  the consumer's. Nothing here writes or raises a limit: do not add a tolerance, override or update
  helper (headroom only prints).
- `src/diff/` (`harness diff budget` and `harness diff guard`, reached from `cli.ts`, no subpath):
  the git diff reader (`git.ts`, `numstat.ts`, `lines.ts`: every file of `merge-base..HEAD` with its
  added and removed lines; attributes come from the merge-base tree, git >= 2.40), the budget
  (`budget.ts`, `glob.ts`), the guard's detectors (`guard.ts`, pure over the parsed diff and a
  HEAD-path probe) and `Diff-Guard` trailers (`trailers.ts`), the manifest `diff` key (`config.ts`,
  read only from a commit's tree: the budget from the merge base, else the base ref tip, else HEAD on first adoption; the guard
  from HEAD; never the working tree, and `diff.base` never) and the commands (`cli.ts`, `guard-cli.ts`). Detector ids are public: renaming one breaks every
  trailer that names it. Shells out to `git` by argv only; no network.
- `src/index.ts` — the public type barrel (manifest + result shapes) PLUS the portable lint-meta
  contract (`IMetaRule` / `IMetaCtx` / `IViolation`) + the ratchet helpers a generated rule imports.

## Tests + gate

`bun:test`. Run before declaring work done, from the repo root:

```
bun run build
node packages/harness/dist/cli.js --version   # must run under plain node
bun run typecheck && bun run lint && bun run test
bun run test:coverage                         # line and function floors in bunfig.toml
bun run check:package                         # publint + attw on the packed tarball
```
