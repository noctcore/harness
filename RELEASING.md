# Releasing

Releases are driven by [changesets](https://github.com/changesets/changesets) and the `release`
workflow (`.github/workflows/release.yml`).

1. A pull request that changes a published package adds a changeset (`bun run changeset`) in the
   entry format of [.changeset/README.md](.changeset/README.md). The `changeset` workflow fails a PR
   that changes a package without one, or whose changeset breaks the format
   (`bun run check:changesets`); a change that releases nothing adds `bun run changeset --empty`.
2. When changesets land on `main`, the release workflow opens or updates a **Version Packages** PR.
   Its version step (`bun run version-packages`, which runs `harness release-notes version`) bumps
   the versions, writes the package CHANGELOGs, records the publish run in
   `changelog/releases.json` and rewrites the root `CHANGELOG.md`, so the PR shows the exact notes.
3. That PR is pushed with `GITHUB_TOKEN`, so GitHub starts no CI for it. Close and reopen it (or
   push an empty commit to its branch) so the required checks run, then merge it.
4. Merging the Version Packages PR, with no changesets pending, publishes to npm, pushes the
   release tags (`@noctcore/harness@x.y.z`), and creates one GitHub release for the publish run,
   named and tagged by the date of its version step (`2026-12-02`; a second run that day is
   `2026-12-02.2`), listing every package and version it published. Nothing else publishes.

If the publish worked but the GitHub release was not created, run the `release` workflow by hand
from `main`: with nothing pending, it creates the missing release for the newest run when every
per-package tag of it exists, and does nothing when the release is already there. The docs
changelog page (`/changelog/`) is rebuilt from the same data file.

Pending changesets combine: two minors waiting at once release as one minor. Merge the Version
Packages PR between them to keep them as separate versions.

## npm

Publishing uses npm trusted publishing (OIDC). There is no npm token in this repository. Each
package needs a trusted publisher on npmjs.com: repository `noctcore/harness`, workflow
`release.yml`, no environment. A new package name has to exist on npm before a trusted publisher
can be added, so its first version is created from the npm website or with a placeholder.

## Versioning

On `0.x`, a minor is any change that can turn a green repo red: a new rule, a stricter default, a
moved tool pin. A patch only fixes or loosens. Rule ids and exported names are public API.
