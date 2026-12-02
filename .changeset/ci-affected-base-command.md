---
'@noctcore/harness': minor
---

Add `harness ci affected-base`, the ci helpers as a command a pipeline's first job runs before any
install: `npx --yes --ignore-scripts @noctcore/harness@<exact> ci affected-base --workflow ci.yml`.
It reads the event from the environment (falling back to the event payload), asks `api.github.com`
for the last successful push run with a timeout, and appends the `affectedEnvLines` to `GITHUB_ENV`
and base, flag, commit-from and commit-to to `GITHUB_OUTPUT`. The workflow, the workspace roots and
every variable and output name come from flags. Every failure (no token, an HTTP error, a timeout,
an unreachable sha) is a full run with the reason printed and exit 0. The command is its own bundle,
loaded only for `ci`, so the runner and every library subpath still make no network call; the
supply-chain test now scans every built file, shared chunks included.
