# Changesets

Every pull request that changes a published package carries a changeset: run `bun run changeset`,
pick the packages and the bump, and describe the change. A change that releases nothing (tests,
docs inside a package) adds an empty one with `bun run changeset --empty`.

On `0.x`, a minor is any change that can turn a green repo red (a new rule, a stricter default, a
moved pin); a patch only fixes or loosens.

## The entry format

The text of a changeset is one entry of the release notes (the GitHub release, the root
CHANGELOG.md and the docs changelog page are all rendered from it):

```md
---
'@noctcore/harness': minor
---

Add the `example` rule, which fails a repo whose lockfile names a registry outside the allowlist.

Behaviour change: `harness lint-meta` now fails a repo that resolves a package from a mirror.

Action needed: list the mirror in the rule's `registries` option to keep it.

Docs: /rules/example/

Any further paragraph is the entry's full text.
```

- The first paragraph is a one-line summary of at most 200 characters.
- `Behaviour change:` what can turn a green repo red or change a result.
- `Action needed:` what a user has to do.
- `Docs:` one path on the docs site.

Each label starts its paragraph, written exactly as above, with the text on the same line. All
three are optional. `bun run check:changesets` (after `bun run build`) checks every pending
changeset, and the `changeset` workflow runs it on every pull request. See the
[release notes guide](https://noctcore.github.io/harness/guides/release-notes/).
