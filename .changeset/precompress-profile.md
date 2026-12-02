---
'@noctcore/harness': minor
---

Add `harness precompress <dir> [--never <path>...] [--min-length n] [--check]` for image build
steps: it writes the `.br` copies like `precompressDir`, or with `--check` reports missing and stale
ones, and exits 1 when nothing is eligible. `parseServedEncoding` now accepts `precompress` options
and carries them on the encoding, so `servedSize`, `loadWebBuild`, `precompressedBody`,
`precompressDir` and `checkPrecompressed` share one serving profile and a file in `never` never
takes the brotli branch. Existing signatures keep working.
