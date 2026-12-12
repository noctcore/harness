# @noctcore/harness

## 0.12.0

Release notes for the publish run with this version, with every package it published and the full text of each entry: [2026-12-12.3](https://github.com/noctcore/harness/releases/tag/2026-12-12.3).

### Minor Changes

- `harness diff budget` now requires `--base` and reads its budget from the manifest committed at the merge base, so a branch cannot loosen it. ([#74](https://github.com/noctcore/harness/pull/74), [docs](https://noctcore.github.io/harness/guides/diff-budget/))

  **Behaviour change:** without `--base` the run is blocked (exit 2), and `diff.base` is never read (the key still loads). `diff.budget` (limits and `exclude`) comes from the manifest committed at the merge base, never the working tree or the branch's own commits; an older, looser budget at the fork point is used as is. When the merge base has no `diff.budget` (a branch forked before the budget landed), the manifest committed at the tip of the `--base` ref is read; only when that has none either (first adoption) is the manifest committed at HEAD read. The result reports which one as `budgetSource` (`merge-base`, `base` or `head`) and in a line of the text report. An invalid manifest at the source it reads is blocked, never skipped.

  **Action needed:** pass `--base <ref>` on every `harness diff budget` call that relied on `diff.base`, land a budget change on the base branch before the branches it should apply to, and once a budget is committed, have CI reject a result with `budgetSource: "head"`.

### Patch Changes

- Treat verdict reviewer names as case-insensitive so `Gate` and `gate` share one record file on every OS. ([#72](https://github.com/noctcore/harness/pull/72))

## 0.11.1

Release notes for the publish run with this version, with every package it published and the full text of each entry: [2026-12-12.2](https://github.com/noctcore/harness/releases/tag/2026-12-12.2).

### Patch Changes

- Fix leftovers in `harness verdict` and `harness diff guard`: record folders are now `<branch>-<hash>`, and guard `.if` and alias checks need a test API receiver. ([#68](https://github.com/noctcore/harness/pull/68))

## 0.11.0

Release notes for the publish run with this version, with every package it published and the full text of each entry: [2026-12-12](https://github.com/noctcore/harness/releases/tag/2026-12-12).

### Minor Changes

- Add `harness diff budget`, which fails a branch whose diff is over a limit on changed lines or changed files. ([#64](https://github.com/noctcore/harness/pull/64), [docs](https://noctcore.github.io/harness/guides/diff-budget/))

  **Behaviour change:** nothing runs unless you call it. It measures the merge base of `--base` and HEAD with renames read as a delete plus an add, counts a binary file as one file and no lines, and reports files that match `diff.budget.exclude` without counting them. It exits 0 (equal to a limit passes), 1 (over) or 2 (blocked: no budget configured, a bad ref or no merge base, an unreadable manifest). It needs git 2.40 or newer, reads attributes from the merge-base tree, and makes no network call.

  **Action needed:** to gate a branch, set `diff.budget` (`maxChangedLines`, `maxChangedFiles`, `exclude`) and optionally `diff.base` in `.noctcore/harness.json`, then run `harness diff budget --base <ref>`.

- Add `harness verdict record` and `check`, and `@noctcore/harness/verdict` with `treeFingerprint`, to pin reviewer verdicts to the tree they judged. ([#66](https://github.com/noctcore/harness/pull/66), [docs](https://noctcore.github.io/harness/guides/verdict/))

  **Behaviour change:** nothing runs unless you call it. `record` stores the last `VERDICT: <TOKEN>` line of a reviewer's output with the commit and a content fingerprint of the tree. `check --require a,b` passes only when each required reviewer accepted this exact tree; a rejected or stale verdict is failed (exit 1) and a missing one is blocked (exit 2). It makes no network call.

  **Action needed:** to use it, set `verdict.dir` (a gitignored folder) and optionally `verdict.accept` in `.noctcore/harness.json`, or pass `--dir`, then run `harness verdict record` after a review and `harness verdict check` before a merge.

- Add `harness diff guard`, which fails a branch that skips tests, guts assertions, adds suppressions or edits the gate's own config. ([#67](https://github.com/noctcore/harness/pull/67), [docs](https://noctcore.github.io/harness/guides/diff-guard/))

  **Behaviour change:** nothing runs unless you call it. It reads the merge base of `--base` and HEAD and reports four detectors: `focus-or-skip` (an added `.only(`, `.skip(`, `xit(` and the like in a test file), `new-suppression` (an added TypeScript ignore directive, ESLint disable, `as any` or coverage-ignore pragma in a non-test source file), `gate-config` (any change under `.noctcore/**` or another protected path, mode-only and binary changes included) and `assertion-gutting` (a test file that removes more assertion lines than it adds, or a deleted test whose source still exists). A line only moved within a file is not a finding. It exits 0, 1 (any unacknowledged finding) or 2 (blocked: a bad ref, a git failure, an unreadable manifest), needs git 2.40 or newer and makes no network call. The shared unified-diff reader now throws on a hunk that arrives before any file header.

  **Action needed:** to gate a branch, run `harness diff guard --base <ref>`; widen it with `diff.guard` (`protected`, `testFiles`, `sourceFiles`, `assertions`, each adding to the defaults) in `.noctcore/harness.json`, and acknowledge a legitimate finding with a `Diff-Guard: <detector-id> <path-glob>: <reason>` commit trailer.

## 0.10.1

Release notes for the publish run with this version, with every package it published and the full text of each entry: [2026-12-03.2](https://github.com/noctcore/harness/releases/tag/2026-12-03.2).

### Patch Changes

- Fix `release-notes backfill` missing releases on merged branches, make `renderInline` match the site renderer, and look up PRs in batches. ([#53](https://github.com/noctcore/harness/pull/53), [docs](https://noctcore.github.io/harness/guides/release-notes/))

  **Behaviour change:** `renderInline` no longer escapes a double quote in text or code as `&quot;` (it stays `"`, inside attributes it is still escaped), and it links bare `http://`, `https://` and `www.` URLs, leaving trailing punctuation outside the link.

  **Action needed:** if a test compares `renderInline` output with literal HTML, update `&quot;` to `"` and expect `<a>` around bare URLs. Copy `site/src/styles/changelog.css` again to get the upgrading summary fix.

## 0.10.0

Release notes for the publish run with this version, with every package it published and the full text of each entry: [2026-12-03](https://github.com/noctcore/harness/releases/tag/2026-12-03).

### Minor Changes

- Add `harness release-notes` and `@noctcore/harness/release-notes`: GitHub releases, a root CHANGELOG.md and a docs changelog page rendered from your changesets. ([#48](https://github.com/noctcore/harness/pull/48), [docs](https://noctcore.github.io/harness/guides/release-notes/))

## 0.9.0

### Minor Changes

- [#44](https://github.com/noctcore/harness/pull/44) [`e4bf44d`](https://github.com/noctcore/harness/commit/e4bf44db49e69fbdca1a1c910749866bd09500fa) Thanks [@Shironex](https://github.com/Shironex)! - Add `harness ci affected-base`, the ci helpers as a command a pipeline's first job runs before any
  install: `npx --yes --ignore-scripts @noctcore/harness@<exact> ci affected-base --workflow ci.yml`.
  It reads the event from the environment (falling back to the event payload), asks `api.github.com`
  for the last successful push run with a timeout, and appends the `affectedEnvLines` to `GITHUB_ENV`
  and base, flag, commit-from and commit-to to `GITHUB_OUTPUT`. The workflow, the workspace roots and
  every variable and output name come from flags. Every failure (no token, an HTTP error, a timeout,
  an unreachable sha) is a full run with the reason printed and exit 0. The command is its own bundle,
  loaded only for `ci`, so the runner and every library subpath still make no network call; the
  supply-chain test now scans every built file, shared chunks included.

- [#43](https://github.com/noctcore/harness/pull/43) [`19160e7`](https://github.com/noctcore/harness/commit/19160e7b022490a95f3a304dc178304fc4cdf216) Thanks [@Shironex](https://github.com/Shironex)! - Add `harness precompress <dir> [--never <path>...] [--min-length n] [--check]` for image build
  steps: it writes the `.br` copies like `precompressDir`, or with `--check` reports missing and stale
  ones, and exits 1 when nothing is eligible. `parseServedEncoding` now accepts `precompress` options
  and carries them on the encoding, so `servedSize`, `loadWebBuild`, `precompressedBody`,
  `precompressDir` and `checkPrecompressed` share one serving profile and a file in `never` never
  takes the brotli branch. Existing signatures keep working.

### Patch Changes

- [#44](https://github.com/noctcore/harness/pull/44) [`620893c`](https://github.com/noctcore/harness/commit/620893c8db6953ee2c59cf99ad0604e3c504bb31) Thanks [@Shironex](https://github.com/Shironex)! - `affectedBaseFrom` quotes each changed path it names in a full-run reason as a JSON string, so a
  file name with a newline (a fork's pull request can add one) cannot start a new log line that a CI
  runner reads as a workflow command. `harness ci affected-base` also escapes any CR or LF in a
  printed line, and refuses a `GITHUB_REPOSITORY` with a `.` or `..` segment, which would point the
  token-bearing request at another API path.

## 0.8.0

### Minor Changes

- [#21](https://github.com/noctcore/harness/pull/21) [`ce36f56`](https://github.com/noctcore/harness/commit/ce36f56e276db8e5add345dfbbdb2cae3f574cab) Thanks [@Shironex](https://github.com/Shironex)! - Add the `@noctcore/harness/ci` subpath: three CI helpers as pure functions over injected git and GitHub lookups.
  
  - `decideAffectedBase(input, deps, options)` (with `chooseBase` and `affectedBaseFrom`) picks the commit a run diffs against: a pull request's base, or on push the head of the last successful push run when it is an ancestor of HEAD. Every doubt is a full run, including a change outside a workspace under `workspaceRoots` (`apps` and `packages` by default). `headShaOfLatestRun` parses the GitHub list-workflow-runs response your repo fetches, and `affectedEnvLines` writes the `GITHUB_ENV` lines (`TURBO_SCM_BASE` and `TURBO_AFFECTED` by default).
  - `commitRange` decides which commits a run lints, and `runCommitlint` lints them with the commitlint command you pass, skipping exempt commits listed by full sha with a reason and their recorded message (`lintPlan`, `exemptionsFor`, `exemptionProblems`). A pull request never uses the exemption list.
  - `collectDueEntries`, `dueReport` and `formatDueReport` list dated ledger entries (`reviewBy` by default) and trivy `expired_at` dates due within 14 days and fail on those within 7, for a scheduled job whose wiring stays in your repo.
  - `nodeCiGitDeps`, `nodeIsWorkspace`, `nodeSpawnInherit` and `readDueSources` are the real I/O.
  
  Nothing that already shipped changes behavior.

- [#25](https://github.com/noctcore/harness/pull/25) [`aa097ff`](https://github.com/noctcore/harness/commit/aa097ff619d03023ee2f4d9f79faab972f8af081) Thanks [@Shironex](https://github.com/Shironex)! - Add the `@noctcore/harness/web-budget` subpath: web bundle budgets for a Vite build, as pure functions over injected file reads.
  
  - `parseManifest` reads the Vite manifest defensively into a graph of script chunks: text that is not JSON, an entry without a `file`, a wrong field type, a path outside the build directory, a reference to an unlisted key and a manifest with no script chunk all throw; unknown fields are ignored.
  - `loadWebBuild` refuses a missing build, a missing manifest, a build older than its `sourceRoots` (skippable under CI) and a directory two builds wrote into, then weighs each file as served.
  - `checkRoutes` holds each route's cold weight (its shell plus the route) and its weight beyond the shell to baselines, with named shells for layout routes.
  - `parseFileBudgets` and `checkFileBudgets` hold file patterns and a route's own chunks (`ownChunks`, taken from the graph) to `"<n> kB"` limits; a pattern or route that names nothing fails.
  - `checkDynamicImports` reports `import()` calls that split nothing (`same-chunk`, `static`, `entry`, `loaded-with`), and fails a build that lists none unless told the app splits nothing.
  - `parseServedEncoding` and `servedSize` weigh a file the way an nginx configuration sends it (gzip level, length floor, types, `gzip_proxied`, `brotli_static`), failing closed on anything the model cannot read; includes and `types` locations it may accept are options.
  - `precompressDir` writes the `.br` copies `brotli_static` serves (old copies removed first), and `checkPrecompressed` checks them.
  - `runBudget` and `headroomFromArgv` run a budget script with prefixed output and an exit code; headroom only prints limits.
  
  Nothing in the module writes or raises a limit, and it has no tolerance or override. Nothing that already shipped changes behavior.

## 0.7.0

### Minor Changes

- [#15](https://github.com/noctcore/harness/pull/15) [`1a7dfd9`](https://github.com/noctcore/harness/commit/1a7dfd9f31380afbbc493771772afa3df569a228) Thanks [@Shironex](https://github.com/Shironex)! - Add hadolint, squawk and trivy to `@noctcore/harness/pinned-tools`, each with a default pin (`HADOLINT` 2.15.1, `SQUAWK` 2.67.0, `TRIVY` 0.75.0) that a repo can replace with its own through the `pin` option.
  
  - `runHadolint(root, deps, options)` lints every Dockerfile git tracks plus the repo's canaries. It reads `.hadolint.yaml` strictly first (`failure-threshold: style`, pragmas off, at least one trusted registry, a reason for every ignored rule) and fails a `# hadolint` pragma before hadolint runs.
  - `runSquawk(root, deps, options)` lints every migration outside a sealed baseline plus the repo's canaries. The baseline (`selectMigrations`, `baselineSeal`, `squawkSha256`) is a ratchet by design: pinned by the sha256 of each file, it only loses members. Squawk directives, bare carriage returns and `standard_conforming_strings` fail before squawk runs, `.squawk.toml` may set only the keys the check knows, and `inspect` adds a repo's own checks of a migration's text.
  - `scanImages(images, deps, options)` scans `docker save` tarballs with trivy for advisories at or above a severity floor that have a fix, and for secrets, after an SBOM canary and a secret canary. `readTrivyIgnoreFile` holds every ignore entry to a statement and an expiry at most 14 days out.
  - `nodeHadolintDeps`, `nodeSquawkDeps`, `nodeTrivyScanDeps` and `nodeCapturedDeps` are the real I/O, and all of them take the `docker` option for another container CLI. `IImagePin` names a pin with an image; `ILinterPin` now extends it.
  
  Nothing that already shipped changes behavior.

## 0.6.0

### Minor Changes

- [#13](https://github.com/noctcore/harness/pull/13) [`f8f03b5`](https://github.com/noctcore/harness/commit/f8f03b55fc2c7527646c1ea73f971acab7605c2a) Thanks [@Shironex](https://github.com/Shironex)! - Read the manifest, the lint-meta registry and default-home baselines from `.noctcore/` instead of `.nightcore/`, a name left over from when the runner lived inside the Nightcore app. `harness check` now reads `.noctcore/harness.json`, `lint-meta` and `catalog` look for `.noctcore/lint-meta/registry.{mts,ts,js}`, and `DEFAULT_BASELINE_DIR` is `.noctcore/lint-meta/baselines`.
  
  Existing repos keep working: when only the `.nightcore/` file exists, the runner reads it and prints one deprecation warning naming the new path. The fallback goes away in 1.0, so move the directory with `git mv .nightcore .noctcore`. When a file exists in both places the run fails with exit 1 and names both, instead of picking one silently. Paths passed explicitly (`--manifest`, `--registry`, `--out`, a `baselineDir`) are read as given.
  
  The locations are now exported from the package root: `CONFIG_DIR`, `MANIFEST_RELATIVE_PATH`, `DEFAULT_REGISTRY_RELATIVE_PATHS`, plus `LEGACY_CONFIG_DIR`, `LEGACY_MANIFEST_RELATIVE_PATH`, `LEGACY_REGISTRY_RELATIVE_PATHS` and `LEGACY_BASELINE_DIR`.

## 0.5.1

### Patch Changes

- [#11](https://github.com/noctcore/harness/pull/11) [`2fbaf42`](https://github.com/noctcore/harness/commit/2fbaf4238179b911e5b312bd0394ff0155659d7c) Thanks [@Shironex](https://github.com/Shironex)! - Run the pinned image through the configured container CLI. `nodeRunDeps({ docker })` named another CLI (such as `podman`) only for the daemon check, the image lookup and the pull, while `runLinter` and `runGitleaks` still spawned `docker`. The run now uses it too, `nodeGitleaksDeps` accepts the same `docker` option, and hand-built deps can set `dockerCommand`.

## 0.5.0

### Minor Changes

- [#4](https://github.com/noctcore/harness/pull/4) [`581615d`](https://github.com/noctcore/harness/commit/581615d3b4d7a36669348332afd92a18861f4864) Thanks [@Shironex](https://github.com/Shironex)! - Add `@noctcore/harness/pinned-tools`: run a linter at exactly its pinned version, natively when the binary on `PATH` reports the pin, else through its image by digest, else blocked with exit 2 (a check that could not run is never a pass).
  
  - `runLinter` with the default `ZIZMOR` and `ACTIONLINT` pins (actionlint needs `SHELLCHECK`) lints `.github/workflows`.
  - `runGitleaks` scans full history at the version CI installs (`pinnedGitleaksVersion` reads it from a workflow), falling back to `GITLEAKS_IMAGE` only when its tag names that version.
  - `fetchPinned` installs the pinned linux x64 or arm64 release assets in CI, refusing any whose sha256 or reported version is not the pin; `placeBinary` replaces an existing symlink instead of writing through it.
  - `nodeRunDeps`, `nodeGitleaksDeps` and `nodeFetchDeps` are the real I/O. `nodeFetchDeps` takes the `download` function from the caller, so the package still makes no network call.

## 0.4.0

### Minor Changes

- [#5](https://github.com/noctcore/harness/pull/5) [`ff01be1`](https://github.com/noctcore/harness/commit/ff01be1056869585bc539db5c50124fad05262c4) Thanks [@Shironex](https://github.com/Shironex)! - Export `portableFileGlob` from the package root: the glob behind the runner's `ctx.glob`, for a repo whose own lint tooling builds its ctx. It follows Node's `fs.globSync` rules under both Node and Bun (whose `globSync` cannot see a dot-directory such as `.github`), returns files only, sorted, and throws on syntax it does not implement instead of matching nothing.

- [#3](https://github.com/noctcore/harness/pull/3) [`2460341`](https://github.com/noctcore/harness/commit/2460341e8224f93819a956f1d0a7f3dafe7e87d9) Thanks [@Shironex](https://github.com/Shironex)! - Add `@noctcore/harness/rules`: generic, configurable lint-meta rules a repo adds to its own registry next to its local ones. Six rules ship, each strict (`ciCritical`, no baseline):
  
  - `lockfile-registry-resolutions`: every package in the pnpm lockfile resolves from the registry with a sha512 integrity hash.
  - `single-version-dependencies`: each listed package resolves to exactly one version.
  - `only-built-dependencies-have-scripts`: `onlyBuiltDependencies` and `ignoredBuiltDependencies` name exactly the installed packages with a build step.
  - `pnpm-patch-ledger`: every patched dependency has a ledger entry with a reason, an upstream link, a removal condition and a review date that has not passed.
  - `github-actions-secret-no-install`: a workflow job that can read a stored secret runs no package install.
  - `github-actions-security-no-cancel`: a security workflow never cancels a run.
  
  A config that would check nothing makes the factory throw, so the registry fails to load instead of passing quietly.
  
  CommonJS consumers now get the `.d.cts` declarations: each `exports` entry names its own `types` under `import` and `require`.

## 0.3.0

- Async lint-meta rules: a rule declares `run`, `runAsync`, or both.
- `catalog` renders a registry's Markdown rule catalog, and `catalog --check` fails when it is stale.
- `ctx.glob` returns files only, and a run that could not finish says so in its summary.
- A walker with Node's glob rules under Bun, whose `globSync` misses dot-directory paths.

## 0.2.0

- `lint-meta --registry` and `check --manifest` point at a committed bundle, and fail closed when
  the named file is missing.
- TypeScript rule registries load through Node's own type stripping (Node 22.18 or later).

## 0.1.0

- The portable Structure-Lock runner: `npx @noctcore/harness check` runs a repo's
  `.nightcore/harness.json` checks in any CI.
- The `lint-meta` subcommand and the published `IMetaRule` contract.
