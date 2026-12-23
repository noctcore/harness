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

If the publish worked but the GitHub release was not created, run the `release` workflow by hand
from `main` and approve the `publish` job: with nothing pending, it creates the missing release for
the newest run when every per-package tag of it exists, and does nothing when the release is already
there. The docs changelog page (`/changelog/`) is rebuilt from the same data file.

Pending changesets combine: two minors waiting at once release as one minor. Merge the Version
Packages PR between them to keep them as separate versions.

## The release approval

`publish` is the only job in `release.yml` with `id-token: write`, and the only one in the `release`
environment (required reviewer: the owner; deployment branches: `main` only). It stops until the
run is approved in the Actions UI, or a repository admin bypasses the protection. A push with nothing
to publish skips it, so nobody is asked to approve a no-op. A manual run from `main` asks for the
approval too. A manual run from any other branch does nothing.

A `publish` run waiting for its approval holds the workflow's concurrency group, so a later push to
`main` queues behind it. Approve or reject it promptly.

npm shows a trusted publish a few minutes after the job ends, so `plan` also counts a version as
published when its `@noctcore/<name>@<version>` tag exists on origin. If a second approval request
appears right after a release, reject it.

## npm

Publishing uses npm trusted publishing (OIDC). There is no npm token in this repository. Each
package needs a trusted publisher on npmjs.com: repository `noctcore/harness`, workflow
`release.yml`, environment `release`. A new package name has to exist on npm before a trusted
publisher can be added, so its first version is created from the npm website or with a placeholder.

### Owner step: bind the trusted publisher to `release`

Do this once per package (`@noctcore/harness` and `@noctcore/harness-mutation`), after the workflow
with `environment: release` is on `main`, not before: a publisher bound to `release` rejects a job
that runs outside it. The environment name is optional on npm, so the current publisher, which names
none, should keep accepting publishes until then. It also accepts a `release.yml` on any branch that
drops the environment, so the approval is not enforced against someone who can push a branch until
that publisher is **deleted**.

On npmjs.com, open the package, then Settings, then Trusted publishing. A connection cannot be
edited, and a package can hold several, so adding a bound one is not enough:

1. Delete the connection that names no environment.
2. Add a GitHub Actions connection: organization `noctcore`, repository `harness`, workflow
   `release.yml`, environment `release`, and allow `npm publish` (it is not allowed by default).

A new connection expires unless its first publish succeeds within 2 days, so do this when a release
is due in that window (for example just before approving a waiting `publish` run), or be ready to
add it again. npm does not check the values when saving: a typo only shows when the publish fails.

The same from a terminal (npm 11.15.0 or later, logged in with 2FA), once per package:

```sh
npm trust list @noctcore/harness
npm trust revoke @noctcore/harness --id=<id from the list>
npm trust github @noctcore/harness --file release.yml --repository noctcore/harness --environment release --allow-publish
```

## Versioning

On `0.x`, a minor is any change that can turn a green repo red: a new rule, a stricter default, a
moved tool pin. A patch only fixes or loosens. Rule ids and exported names are public API.
