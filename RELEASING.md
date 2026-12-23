# Releasing

Releases are driven by [changesets](https://github.com/changesets/changesets) and the `release`
workflow (`.github/workflows/release.yml`).

1. A pull request that changes a published package adds a changeset (`bun run changeset`) in the
   entry format of [.changeset/README.md](.changeset/README.md). The `changeset` workflow fails a PR
   that changes a package without one, or whose changeset breaks the format
   (`bun run check:changesets`); a change that releases nothing adds `bun run changeset --empty`.
2. When changesets land on `main`, the release workflow opens or updates a **Version Packages** PR.
   A `plan` job reads the tree (`bun scripts/release-plan.ts`); with changesets pending, the
   `version` job runs, with no approval. Its version step (`bun run version-packages`, which runs
   `harness release-notes version`) bumps the versions, writes the package CHANGELOGs, records the
   publish run in `changelog/releases.json` and rewrites the root `CHANGELOG.md`, so the PR shows
   the exact notes.
3. That PR is pushed with `GITHUB_TOKEN`, so GitHub starts no CI for it. Close and reopen it (or
   push an empty commit to its branch) so the required checks run, then merge it.
4. Merging the Version Packages PR, with no changesets pending and a version npm does not have,
   starts the `publish` job, which **waits for the owner's approval** (see below). Once approved it
   builds and tests, publishes to npm, pushes the release tags (`@noctcore/harness@x.y.z`), and
   creates one GitHub release for the publish run, named and tagged by the date of its version step
   (`2026-12-02`; a second run that day is `2026-12-02.2`), listing every package and version it
   published. Nothing else publishes.

If the publish worked but the GitHub release was not created, see [Recovery](#recovery). The docs
changelog page (`/changelog/`) is rebuilt from the same data file.

Pending changesets combine: two minors waiting at once release as one minor. Merge the Version
Packages PR between them to keep them as separate versions.

## The release approval

`publish` is the only job in `release.yml` with `id-token: write`, and the only one in the `release`
environment (required reviewer: the owner; deployment branches: `main` only). It stops until the run
is approved in the Actions UI, or a repository admin bypasses the protection. A push with nothing to
publish skips it, so nobody is asked to approve a no-op. A manual run from `main` reaches `publish`,
and asks for the approval, only when no changesets are pending; with changesets pending it only
updates the Version Packages PR (with only empty changesets pending it does nothing). A manual run
from any other branch does nothing.

A `publish` run waiting for its approval holds the workflow's concurrency group, so a later push to
`main` queues behind it. Approve or reject it promptly.

npm shows a trusted publish a few minutes after the job ends, so `plan` also counts a version as
published when its `@noctcore/<name>@<version>` tag exists on origin. If a second approval request
appears right after a release, reject it.

## Recovery

- **A queued run was cancelled because a newer push replaced it** (GitHub keeps one waiting run per
  concurrency group), and it should have published: treat it as a rejected one, below.
- **A publish was rejected, or failed before any package was published, and nothing new is pending
  on `main`:** run the `release` workflow by hand from `main` and approve `publish`.
- **The same, but a new changeset has landed on `main` since:** a manual run no longer reaches
  `publish`. Re-run the original run from its page under Actions. A re-run plans at that run's own
  commit, where nothing was pending. The `plan` job of the newer run warns about the version it
  leaves unpublished.
- **Never re-run an old publish after a newer version of one of its packages is out:** it may move
  the `latest` tag back to the older version (inferred from `changeset publish` tagging what it
  publishes as `latest`; not tested).
- **A publish stopped part way:** re-run the original run from its page under Actions. Do not start
  a manual run: when `main` has moved, it would tag the second package on another commit, and the
  recovery step then refuses because the tags "point at different commits". The re-run publishes the
  rest and skips what is on npm. Its release step can then fail, because it published fewer packages
  than the publish run lists. Once every package is published, create the release as in the next
  item.
- **Everything is published but the GitHub release is missing:** run the workflow by hand from
  `main` and approve `publish`. It creates the release of the newest publish run when every
  per-package tag of it exists, and does nothing when the release is already there. With a changeset
  pending on `main`, a manual run does not get there: on an up to date `main` with the tags fetched,
  run `bun run build` and `bun run release-notes release --recover` (needs `gh auth login`).

GitHub re-runs a workflow run only up to
[30 days after its first run](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs);
after that, a manual run from `main` still publishes the version while no changesets are pending,
and otherwise it stays unpublished and its changes ship with that package's next version.

## npm

Publishing uses npm trusted publishing (OIDC). There is no npm token in this repository. Each
package needs a trusted publisher on npmjs.com: repository `noctcore/harness`, workflow
`release.yml`, environment `release`. A new package name has to exist on npm before a trusted
publisher can be added, so its first version is created with a placeholder publish.

### Owner steps: bind the trusted publishers to `release`

For `@noctcore/harness` and `@noctcore/harness-mutation`. A trusted publisher that names no
environment accepts a `release.yml` on any branch that drops `environment:`, so until it is gone the
approval is not enforced against someone who can push a branch. A connection cannot be edited, and a
package can hold several, so adding a bound one beside it is not enough.

1. **After the workflow with `environment: release` is merged, delete the connection that names no
   environment on every package at once.** On npmjs.com: the package, Settings, Trusted publishing.
   From then on CI cannot publish, so it fails closed. (Inferred: npm's docs do not say what a
   publish gets when no connection is left. This repository holds no npm token.)
2. **Add the bound connection only while a `publish` run that publishes that package is waiting for
   approval**, then approve the run. Add a GitHub Actions connection: organization `noctcore`,
   repository `harness`, workflow `release.yml`, environment `release`, and allow `npm publish` (it
   is not allowed by default). A new connection expires unless its first publish succeeds within 2
   days, so one added ahead of time and left unused is lost.
3. **If a connection expired, delete it** before adding it again.

The packages are released separately, so each is bound separately, at its own first waiting run.
npm does not check the values when saving: a typo only shows when the publish fails.

The same from a terminal (npm 11.15.0 or later, logged in with 2FA), shown for one package:

```sh
npm trust list @noctcore/harness
# step 1
npm trust revoke @noctcore/harness --id=<id from the list>
# step 2
npm trust github @noctcore/harness --file release.yml --repository noctcore/harness \
  --environment release --allow-publish
```

## Versioning

On `0.x`, a minor is any change that can turn a green repo red: a new rule, a stricter default, a
moved tool pin. A patch only fixes or loosens. Rule ids and exported names are public API.
