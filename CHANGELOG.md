# Changelog

<!-- Generated from changelog/releases.json by harness release-notes. Edit the changesets, not this file. -->

Each package has its own version. Each section is one publish run, named by its date, with every package and version it published. The same notes are on the [docs site](https://noctcore.github.io/harness/changelog/) and in the GitHub release of each run.

## 2026-12-12.3

Published `@noctcore/harness` 0.12.0.

### Behaviour changes and actions needed

- `@noctcore/harness`: `harness diff budget` now requires `--base` and reads its budget from the manifest committed at the merge base, so a branch cannot loosen it. ([#74](https://github.com/noctcore/harness/pull/74), [docs](https://noctcore.github.io/harness/guides/diff-budget/))

  **Behaviour change:** without `--base` the run is blocked (exit 2), and `diff.base` is never read (the key still loads). `diff.budget` (limits and `exclude`) comes from the manifest committed at the merge base, never the working tree or the branch's own commits; an older, looser budget at the fork point is used as is. When the merge base has no `diff.budget` (a branch forked before the budget landed), the manifest committed at the tip of the `--base` ref is read; only when that has none either (first adoption) is the manifest committed at HEAD read. The result reports which one as `budgetSource` (`merge-base`, `base` or `head`) and in a line of the text report. An invalid manifest at the source it reads is blocked, never skipped.

  **Action needed:** pass `--base <ref>` on every `harness diff budget` call that relied on `diff.base`, land a budget change on the base branch before the branches it should apply to, and once a budget is committed, have CI reject a result with `budgetSource: "head"`.

### Fixes

- `@noctcore/harness`: Treat verdict reviewer names as case-insensitive so `Gate` and `gate` share one record file on every OS. ([#72](https://github.com/noctcore/harness/pull/72))

  <details><summary>Details</summary>

  The record file is named from the lower-cased reviewer, `check --require` matches the record's reviewer ignoring case, and the record keeps the name as given.

  A record written by 0.11.1 under an upper-case reviewer file name is not found on a case-sensitive file system (Linux); record it again.

  </details>

## 2026-12-12.2

Published `@noctcore/harness` 0.11.1.

### Fixes

- `@noctcore/harness`: Fix leftovers in `harness verdict` and `harness diff guard`: record folders are now `<branch>-<hash>`, and guard `.if` and alias checks need a test API receiver. ([#68](https://github.com/noctcore/harness/pull/68))

  <details><summary>Details</summary>

  `verdict record` names each branch folder as its cleaned, lower-cased name plus a 12 digit hash of the exact name, so two different branch names (including ones that differ only by case) never share a record file. Records written by 0.11.0 sit under the old folder names and are not found; record the verdicts again, no migration is needed because none are in use yet. A manifest `verdict.dir` of `.` is now reported as the repository root itself, not as outside the repository.

  `diff guard` still flags every `.only(`, `.skip(` and `.todo(` call on any receiver, but flags `.if(`, `.skipIf(`, `.runIf(`, a non-call bracket form and an end-of-line alias only on a test API receiver, so `config.if(`, `obj['skip']` and `x = opts.only,` are no longer findings. A bare `Diff-Guard:` trailer with nothing after the colon is now a `bad-trailer` finding, and `diff.guard.protected` globs and paths are compared in Unicode NFC. The `diff budget` and `diff guard` guides document the trailer format, `git mv` of a test file, the JS and TS scope of `new-suppression`, and that `diff budget` reads its limits from the branch it measures.

  </details>

## 2026-12-12

Published `@noctcore/harness` 0.11.0.

### Behaviour changes and actions needed

- `@noctcore/harness`: Add `harness diff budget`, which fails a branch whose diff is over a limit on changed lines or changed files. ([#64](https://github.com/noctcore/harness/pull/64), [docs](https://noctcore.github.io/harness/guides/diff-budget/))

  **Behaviour change:** nothing runs unless you call it. It measures the merge base of `--base` and HEAD with renames read as a delete plus an add, counts a binary file as one file and no lines, and reports files that match `diff.budget.exclude` without counting them. It exits 0 (equal to a limit passes), 1 (over) or 2 (blocked: no budget configured, a bad ref or no merge base, an unreadable manifest). It needs git 2.40 or newer, reads attributes from the merge-base tree, and makes no network call.

  **Action needed:** to gate a branch, set `diff.budget` (`maxChangedLines`, `maxChangedFiles`, `exclude`) and optionally `diff.base` in `.noctcore/harness.json`, then run `harness diff budget --base <ref>`.

- `@noctcore/harness`: Add `harness verdict record` and `check`, and `@noctcore/harness/verdict` with `treeFingerprint`, to pin reviewer verdicts to the tree they judged. ([#66](https://github.com/noctcore/harness/pull/66), [docs](https://noctcore.github.io/harness/guides/verdict/))

  **Behaviour change:** nothing runs unless you call it. `record` stores the last `VERDICT: <TOKEN>` line of a reviewer's output with the commit and a content fingerprint of the tree. `check --require a,b` passes only when each required reviewer accepted this exact tree; a rejected or stale verdict is failed (exit 1) and a missing one is blocked (exit 2). It makes no network call.

  **Action needed:** to use it, set `verdict.dir` (a gitignored folder) and optionally `verdict.accept` in `.noctcore/harness.json`, or pass `--dir`, then run `harness verdict record` after a review and `harness verdict check` before a merge.

- `@noctcore/harness`: Add `harness diff guard`, which fails a branch that skips tests, guts assertions, adds suppressions or edits the gate's own config. ([#67](https://github.com/noctcore/harness/pull/67), [docs](https://noctcore.github.io/harness/guides/diff-guard/))

  **Behaviour change:** nothing runs unless you call it. It reads the merge base of `--base` and HEAD and reports four detectors: `focus-or-skip` (an added `.only(`, `.skip(`, `xit(` and the like in a test file), `new-suppression` (an added TypeScript ignore directive, ESLint disable, `as any` or coverage-ignore pragma in a non-test source file), `gate-config` (any change under `.noctcore/**` or another protected path, mode-only and binary changes included) and `assertion-gutting` (a test file that removes more assertion lines than it adds, or a deleted test whose source still exists). A line only moved within a file is not a finding. It exits 0, 1 (any unacknowledged finding) or 2 (blocked: a bad ref, a git failure, an unreadable manifest), needs git 2.40 or newer and makes no network call. The shared unified-diff reader now throws on a hunk that arrives before any file header.

  **Action needed:** to gate a branch, run `harness diff guard --base <ref>`; widen it with `diff.guard` (`protected`, `testFiles`, `sourceFiles`, `assertions`, each adding to the defaults) in `.noctcore/harness.json`, and acknowledge a legitimate finding with a `Diff-Guard: <detector-id> <path-glob>: <reason>` commit trailer.

## 2026-12-03.2

Published `@noctcore/harness` 0.10.1.

### Behaviour changes and actions needed

- `@noctcore/harness`: Fix `release-notes backfill` missing releases on merged branches, make `renderInline` match the site renderer, and look up PRs in batches. ([#53](https://github.com/noctcore/harness/pull/53), [docs](https://noctcore.github.io/harness/guides/release-notes/))

  **Behaviour change:** `renderInline` no longer escapes a double quote in text or code as `&quot;` (it stays `"`, inside attributes it is still escaped), and it links bare `http://`, `https://` and `www.` URLs, leaving trailing punctuation outside the link.

  **Action needed:** if a test compares `renderInline` output with literal HTML, update `&quot;` to `"` and expect `<a>` around bare URLs. Copy `site/src/styles/changelog.css` again to get the upgrading summary fix.

  <details><summary>Details</summary>

  `backfill` now runs `git log --full-history`, so a Version Packages commit hidden by history simplification (a release on a branch that was merged back) is found. It asks GitHub for the PR and closed issues of up to 25 commits per GraphQL request instead of two calls per changeset, and falls back to one commit at a time, with a warning, if a batch fails. In the docs changelog styles, inline code in a "Before you upgrade" summary no longer renders in synthetic bold.

  </details>

## 2026-12-03

Published `@noctcore/harness` 0.10.0.

### New

- `@noctcore/harness`: Add `harness release-notes` and `@noctcore/harness/release-notes`: GitHub releases, a root CHANGELOG.md and a docs changelog page rendered from your changesets. ([#48](https://github.com/noctcore/harness/pull/48), [docs](https://noctcore.github.io/harness/guides/release-notes/))

  <details><summary>Details</summary>

  A repository releases in one of two shapes. `fixed`: every package shares a version, and each version gets one GitHub release tagged `v1.2.0`. `independent`: each publish run gets one release, named and tagged by the date of its version step (`2026-12-02`, a second run that day `2026-12-02.2`), listing every package and version it published. The notes live in a committed data file (`changelog/releases.json`), configured by `.noctcore/release-notes.json`.

  The commands are `version` (the version step: `changeset version`, then the notes recorded), `render`, `release` (one GitHub release through `gh`, run only when something was published, with a manual recovery path that checks the per-package tags and npm), `check` (the entry format, and no package the repository does not release), `backfill` and `changelog`. `@noctcore/harness/changesets-changelog` is the hook for `.changeset/config.json`.

  The changeset front matter is parsed without a dependency, held to `@changesets/parse` by a differential test. GitHub lookups are optional and time limited, in the command's own bundle; `render`, `check` and `changelog` work offline, and the subpath makes no network call. It also exports the docs page's model, an inline Markdown renderer and the build check that every published version is on the page.

  </details>

## 2026-12-02

Published `@noctcore/harness` 0.9.0 and `@noctcore/harness-mutation` 0.2.0.

### New

- `@noctcore/harness`: Add `harness ci affected-base`, the ci helpers as a command a pipeline's first job runs before any install: `npx --yes --ignore-scripts @noctcore/harness@<exact> ci affected-base --workflow ci.yml`. ([#44](https://github.com/noctcore/harness/pull/44))

  <details><summary>Details</summary>

  Add `harness ci affected-base`, the ci helpers as a command a pipeline's first job runs before any
  install: `npx --yes --ignore-scripts @noctcore/harness@<exact> ci affected-base --workflow ci.yml`.
  It reads the event from the environment (falling back to the event payload), asks `api.github.com`
  for the last successful push run with a timeout, and appends the `affectedEnvLines` to `GITHUB_ENV`
  and base, flag, commit-from and commit-to to `GITHUB_OUTPUT`. The workflow, the workspace roots and
  every variable and output name come from flags. Every failure (no token, an HTTP error, a timeout,
  an unreachable sha) is a full run with the reason printed and exit 0. The command is its own bundle,
  loaded only for `ci`, so the runner and every library subpath still make no network call; the
  supply-chain test now scans every built file, shared chunks included.

  </details>

- `@noctcore/harness-mutation`: Stop Stryker's whole process tree on a signal, and make ledger review dates visible to the due-date scan. ([#45](https://github.com/noctcore/harness/pull/45))

  <details><summary>Details</summary>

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

  </details>

- `@noctcore/harness`: Add `harness precompress <dir> [--never <path>...] [--min-length n] [--check]` for image build steps: it writes the `.br` copies like `precompressDir`, or with `--check` reports missing and stale ones, and exits 1 when nothing is eligible. ([#43](https://github.com/noctcore/harness/pull/43))

  <details><summary>Details</summary>

  Add `harness precompress <dir> [--never <path>...] [--min-length n] [--check]` for image build
  steps: it writes the `.br` copies like `precompressDir`, or with `--check` reports missing and stale
  ones, and exits 1 when nothing is eligible. `parseServedEncoding` now accepts `precompress` options
  and carries them on the encoding, so `servedSize`, `loadWebBuild`, `precompressedBody`,
  `precompressDir` and `checkPrecompressed` share one serving profile and a file in `never` never
  takes the brotli branch. Existing signatures keep working.

  </details>

### Fixes

- `@noctcore/harness`: `affectedBaseFrom` quotes each changed path it names in a full-run reason as a JSON string, so a file name with a newline (a fork's pull request can add one) cannot start a new log line that a CI runner reads as a workflow command. ([#44](https://github.com/noctcore/harness/pull/44))

  <details><summary>Details</summary>

  `affectedBaseFrom` quotes each changed path it names in a full-run reason as a JSON string, so a
  file name with a newline (a fork's pull request can add one) cannot start a new log line that a CI
  runner reads as a workflow command. `harness ci affected-base` also escapes any CR or LF in a
  printed line, and refuses a `GITHUB_REPOSITORY` with a `.` or `..` segment, which would point the
  token-bearing request at another API path.

  </details>

## 2026-11-18.2

Published `@noctcore/harness` 0.8.0 and `@noctcore/harness-mutation` 0.1.0.

### New

- `@noctcore/harness`: Add the `@noctcore/harness/ci` subpath: three CI helpers as pure functions over injected git and GitHub lookups. ([#21](https://github.com/noctcore/harness/pull/21))

  <details><summary>Details</summary>

  - `decideAffectedBase(input, deps, options)` (with `chooseBase` and `affectedBaseFrom`) picks the commit a run diffs against: a pull request's base, or on push the head of the last successful push run when it is an ancestor of HEAD. Every doubt is a full run, including a change outside a workspace under `workspaceRoots` (`apps` and `packages` by default). `headShaOfLatestRun` parses the GitHub list-workflow-runs response your repo fetches, and `affectedEnvLines` writes the `GITHUB_ENV` lines (`TURBO_SCM_BASE` and `TURBO_AFFECTED` by default).
  - `commitRange` decides which commits a run lints, and `runCommitlint` lints them with the commitlint command you pass, skipping exempt commits listed by full sha with a reason and their recorded message (`lintPlan`, `exemptionsFor`, `exemptionProblems`). A pull request never uses the exemption list.
  - `collectDueEntries`, `dueReport` and `formatDueReport` list dated ledger entries (`reviewBy` by default) and trivy `expired_at` dates due within 14 days and fail on those within 7, for a scheduled job whose wiring stays in your repo.
  - `nodeCiGitDeps`, `nodeIsWorkspace`, `nodeSpawnInherit` and `readDueSources` are the real I/O.

  Nothing that already shipped changes behavior.

  </details>

- `@noctcore/harness-mutation`: New package: a mutation-testing gate over Stryker (an optional peer dependency, never imported). ([#26](https://github.com/noctcore/harness/pull/26))

  <details><summary>Details</summary>

  New package: a mutation-testing gate over Stryker (an optional peer dependency, never imported).
  `runMutation` runs a whole-package check held to a score baseline that may only rise (a drop past
  the tolerance fails, a rise past the margin fails until recorded) or a changed-line check that fails
  any surviving mutant on the lines a branch changed. Accepted mutants go in a ledger with a reason
  and a review date, and an entry fails once that date has passed. `nodeMutationDeps` holds the real
  I/O and `finishVerdict` the verdict line and exit code. Every app-specific value is an option.

  </details>

- `@noctcore/harness`: Add the `@noctcore/harness/web-budget` subpath: web bundle budgets for a Vite build, as pure functions over injected file reads. ([#25](https://github.com/noctcore/harness/pull/25))

  <details><summary>Details</summary>

  - `parseManifest` reads the Vite manifest defensively into a graph of script chunks: text that is not JSON, an entry without a `file`, a wrong field type, a path outside the build directory, a reference to an unlisted key and a manifest with no script chunk all throw; unknown fields are ignored.
  - `loadWebBuild` refuses a missing build, a missing manifest, a build older than its `sourceRoots` (skippable under CI) and a directory two builds wrote into, then weighs each file as served.
  - `checkRoutes` holds each route's cold weight (its shell plus the route) and its weight beyond the shell to baselines, with named shells for layout routes.
  - `parseFileBudgets` and `checkFileBudgets` hold file patterns and a route's own chunks (`ownChunks`, taken from the graph) to `"<n> kB"` limits; a pattern or route that names nothing fails.
  - `checkDynamicImports` reports `import()` calls that split nothing (`same-chunk`, `static`, `entry`, `loaded-with`), and fails a build that lists none unless told the app splits nothing.
  - `parseServedEncoding` and `servedSize` weigh a file the way an nginx configuration sends it (gzip level, length floor, types, `gzip_proxied`, `brotli_static`), failing closed on anything the model cannot read; includes and `types` locations it may accept are options.
  - `precompressDir` writes the `.br` copies `brotli_static` serves (old copies removed first), and `checkPrecompressed` checks them.
  - `runBudget` and `headroomFromArgv` run a budget script with prefixed output and an exit code; headroom only prints limits.

  Nothing in the module writes or raises a limit, and it has no tolerance or override. Nothing that already shipped changes behavior.

  </details>

## 2026-11-18

Published `@noctcore/harness` 0.7.0.

### New

- `@noctcore/harness`: Add hadolint, squawk and trivy to `@noctcore/harness/pinned-tools`, each with a default pin (`HADOLINT` 2.15.1, `SQUAWK` 2.67.0, `TRIVY` 0.75.0) that a repo can replace with its own through the `pin` option. ([#15](https://github.com/noctcore/harness/pull/15))

  <details><summary>Details</summary>

  - `runHadolint(root, deps, options)` lints every Dockerfile git tracks plus the repo's canaries. It reads `.hadolint.yaml` strictly first (`failure-threshold: style`, pragmas off, at least one trusted registry, a reason for every ignored rule) and fails a `# hadolint` pragma before hadolint runs.
  - `runSquawk(root, deps, options)` lints every migration outside a sealed baseline plus the repo's canaries. The baseline (`selectMigrations`, `baselineSeal`, `squawkSha256`) is a ratchet by design: pinned by the sha256 of each file, it only loses members. Squawk directives, bare carriage returns and `standard_conforming_strings` fail before squawk runs, `.squawk.toml` may set only the keys the check knows, and `inspect` adds a repo's own checks of a migration's text.
  - `scanImages(images, deps, options)` scans `docker save` tarballs with trivy for advisories at or above a severity floor that have a fix, and for secrets, after an SBOM canary and a secret canary. `readTrivyIgnoreFile` holds every ignore entry to a statement and an expiry at most 14 days out.
  - `nodeHadolintDeps`, `nodeSquawkDeps`, `nodeTrivyScanDeps` and `nodeCapturedDeps` are the real I/O, and all of them take the `docker` option for another container CLI. `IImagePin` names a pin with an image; `ILinterPin` now extends it.

  Nothing that already shipped changes behavior.

  </details>

## 2026-11-17.4

Published `@noctcore/harness` 0.6.0.

### New

- `@noctcore/harness`: Read the manifest, the lint-meta registry and default-home baselines from `.noctcore/` instead of `.nightcore/`, a name left over from when the runner lived inside the Nightcore app. ([#13](https://github.com/noctcore/harness/pull/13))

  <details><summary>Details</summary>

  Read the manifest, the lint-meta registry and default-home baselines from `.noctcore/` instead of `.nightcore/`, a name left over from when the runner lived inside the Nightcore app. `harness check` now reads `.noctcore/harness.json`, `lint-meta` and `catalog` look for `.noctcore/lint-meta/registry.{mts,ts,js}`, and `DEFAULT_BASELINE_DIR` is `.noctcore/lint-meta/baselines`.

  Existing repos keep working: when only the `.nightcore/` file exists, the runner reads it and prints one deprecation warning naming the new path. The fallback goes away in 1.0, so move the directory with `git mv .nightcore .noctcore`. When a file exists in both places the run fails with exit 1 and names both, instead of picking one silently. Paths passed explicitly (`--manifest`, `--registry`, `--out`, a `baselineDir`) are read as given.

  The locations are now exported from the package root: `CONFIG_DIR`, `MANIFEST_RELATIVE_PATH`, `DEFAULT_REGISTRY_RELATIVE_PATHS`, plus `LEGACY_CONFIG_DIR`, `LEGACY_MANIFEST_RELATIVE_PATH`, `LEGACY_REGISTRY_RELATIVE_PATHS` and `LEGACY_BASELINE_DIR`.

  </details>

## 2026-11-17.3

Published `@noctcore/harness` 0.5.1.

### Fixes

- `@noctcore/harness`: Run the pinned image through the configured container CLI. ([#11](https://github.com/noctcore/harness/pull/11))

  <details><summary>Details</summary>

  Run the pinned image through the configured container CLI. `nodeRunDeps({ docker })` named another CLI (such as `podman`) only for the daemon check, the image lookup and the pull, while `runLinter` and `runGitleaks` still spawned `docker`. The run now uses it too, `nodeGitleaksDeps` accepts the same `docker` option, and hand-built deps can set `dockerCommand`.

  </details>

## 2026-11-17.2

Published `@noctcore/harness` 0.5.0.

### New

- `@noctcore/harness`: Add `@noctcore/harness/pinned-tools`: run a linter at exactly its pinned version, natively when the binary on `PATH` reports the pin, else through its image by digest, else blocked with exit 2 (a check that could not run is never a pass). ([#4](https://github.com/noctcore/harness/pull/4))

  <details><summary>Details</summary>

  - `runLinter` with the default `ZIZMOR` and `ACTIONLINT` pins (actionlint needs `SHELLCHECK`) lints `.github/workflows`.
  - `runGitleaks` scans full history at the version CI installs (`pinnedGitleaksVersion` reads it from a workflow), falling back to `GITLEAKS_IMAGE` only when its tag names that version.
  - `fetchPinned` installs the pinned linux x64 or arm64 release assets in CI, refusing any whose sha256 or reported version is not the pin; `placeBinary` replaces an existing symlink instead of writing through it.
  - `nodeRunDeps`, `nodeGitleaksDeps` and `nodeFetchDeps` are the real I/O. `nodeFetchDeps` takes the `download` function from the caller, so the package still makes no network call.

  </details>

## 2026-11-17

Published `@noctcore/harness` 0.4.0.

### New

- `@noctcore/harness`: Export `portableFileGlob` from the package root: the glob behind the runner's `ctx.glob`, for a repo whose own lint tooling builds its ctx. ([#5](https://github.com/noctcore/harness/pull/5))

  <details><summary>Details</summary>

  Export `portableFileGlob` from the package root: the glob behind the runner's `ctx.glob`, for a repo whose own lint tooling builds its ctx. It follows Node's `fs.globSync` rules under both Node and Bun (whose `globSync` cannot see a dot-directory such as `.github`), returns files only, sorted, and throws on syntax it does not implement instead of matching nothing.

  </details>

- `@noctcore/harness`: Add `@noctcore/harness/rules`: generic, configurable lint-meta rules a repo adds to its own registry next to its local ones. Six rules ship, each strict (`ciCritical`, no baseline): ([#3](https://github.com/noctcore/harness/pull/3))

  <details><summary>Details</summary>

  - `lockfile-registry-resolutions`: every package in the pnpm lockfile resolves from the registry with a sha512 integrity hash.
  - `single-version-dependencies`: each listed package resolves to exactly one version.
  - `only-built-dependencies-have-scripts`: `onlyBuiltDependencies` and `ignoredBuiltDependencies` name exactly the installed packages with a build step.
  - `pnpm-patch-ledger`: every patched dependency has a ledger entry with a reason, an upstream link, a removal condition and a review date that has not passed.
  - `github-actions-secret-no-install`: a workflow job that can read a stored secret runs no package install.
  - `github-actions-security-no-cancel`: a security workflow never cancels a run.

  A config that would check nothing makes the factory throw, so the registry fails to load instead of passing quietly.

  CommonJS consumers now get the `.d.cts` declarations: each `exports` entry names its own `types` under `import` and `require`.

  </details>

## 0.1.0 to 0.3.0

0.1.0 was the first release of `@noctcore/harness`: the portable Structure-Lock runner (`npx @noctcore/harness check` runs the checks a repository's manifest declares in any CI), the `lint-meta` subcommand and the published `IMetaRule` contract.

0.2.0 added `lint-meta --registry` and `check --manifest`, which point at a committed bundle and fail closed when the named file is missing, and loaded TypeScript rule registries through Node's own type stripping (Node 22.18 or later).

0.3.0 added async lint-meta rules (`run`, `runAsync` or both) and the `catalog` command with `catalog --check`; `ctx.glob` returns files only, and under Bun a walker follows Node's glob rules.

These versions were released before changesets; their entries are in `packages/harness/CHANGELOG.md`.
