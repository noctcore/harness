---
'@noctcore/harness': patch
---

Fix `release-notes backfill` missing releases on merged branches, make `renderInline` match the site renderer, and look up PRs in batches.

Behaviour change: `renderInline` no longer escapes a double quote in text or code as `&quot;` (it stays `"`, inside attributes it is still escaped), and it links bare `http://`, `https://` and `www.` URLs, leaving trailing punctuation outside the link.

Action needed: if a test compares `renderInline` output with literal HTML, update `&quot;` to `"` and expect `<a>` around bare URLs. Copy `site/src/styles/changelog.css` again to get the upgrading summary fix.

Docs: /guides/release-notes/

`backfill` now runs `git log --full-history`, so a Version Packages commit hidden by history simplification (a release on a branch that was merged back) is found. It asks GitHub for the PR and closed issues of up to 25 commits per GraphQL request instead of two calls per changeset, and falls back to one commit at a time, with a warning, if a batch fails. In the docs changelog styles, inline code in a "Before you upgrade" summary no longer renders in synthetic bold.
