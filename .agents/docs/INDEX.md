# Architecture map

Start with one overview. Use `read_file` with `outline: true` on the detailed
guide or implementation for line numbers, then request only relevant ranges.

- **Renderer / GI, RTGI, Split Radiance Cascades, multi-bounce lighting:**
  [Frame overview](renderer/gi/overview.md). For shader contracts, resource
  layouts and pass-by-pass details, see [SRCGI](SRCGI.md).
- **Desktop / Hush:** [Tray and panel lifecycle](desktop-tray.md).
- **Diagnostics:** [Smoke checks and reporting](smoke.md).

## Maintaining overviews

Keep each overview short: who owns the data, how it moves, invariants and where
to verify. Link deeper guides instead of duplicating implementation details.
Use the GI overview's `hush-sources` comment to list up to 32 project-relative
source paths (JS, MJS, TS, WGSL or Python). Hush checks these files locally on
full `read_file` reads of the overview. A mismatch or unreadable file adds a
warning, not a rewrite. After reviewing source changes, update the guide, then
replace the fingerprint with the value reported by Hush. Re-read to verify.
A matching fingerprint only covers listed files; add new dependencies explicitly.
