---
'@noctcore/harness': minor
---

Add `harness release-notes` and `@noctcore/harness/release-notes`: GitHub releases, a root CHANGELOG.md and a docs changelog page rendered from your changesets.

Docs: /guides/release-notes/

A repository releases in one of two shapes. `fixed`: every package shares a version, and each version gets one GitHub release tagged `v1.2.0`. `independent`: each publish run gets one release, named and tagged by the date of its version step (`2026-12-02`, a second run that day `2026-12-02.2`), listing every package and version it published. The notes live in a committed data file (`changelog/releases.json`), configured by `.noctcore/release-notes.json`.

The commands are `version` (the version step: `changeset version`, then the notes recorded), `render`, `release` (one GitHub release through `gh`, run only when something was published, with a manual recovery path that checks the per-package tags and npm), `check` (the entry format, and no package the repository does not release), `backfill` and `changelog`. `@noctcore/harness/changesets-changelog` is the hook for `.changeset/config.json`.

The changeset front matter is parsed without a dependency, held to `@changesets/parse` by a differential test. GitHub lookups are optional and time limited, in the command's own bundle; `render`, `check` and `changelog` work offline, and the subpath makes no network call. It also exports the docs page's model, an inline Markdown renderer and the build check that every published version is on the page.
