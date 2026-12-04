# Distribution and update recovery

Release tags use `vMAJOR.MINOR.PATCH` with an optional prerelease suffix. The
tag, checkout, and embedded version must agree. The release commit must belong
to `origin/main`. Native artifact acceptance is a release prerequisite. The
release verifier checks archive membership and compares each regular member's
bytes with the corresponding raw asset. License and notice files ship unchanged.

Installer scripts are limited to 4 MiB with a 30-second deadline. The standalone
release installer allows up to 1 MiB for release metadata, 64 KiB for checksums,
and 256 MiB for an archive. Each download has a 10-second connection limit and
a 120-second deadline. Regular binary and helper members must match the raw
asset checksums before activation.

The binary and helper use stable names under `~/.tret/bin` and resolve through
one `current` link. The installer verifies both files in a private release
directory before moving that link. Migration copies any legacy pair into an
initial version so the stable names can be converted while preserving their
existing contents. Rerun the installer after an interrupted activation. The
previously active version remains selected until the pointer moves.

The uninstall script confirms removal of recognized links and preserves the
tracking store, previous versions, and staged files for manual review. Bare
`tret update` follows this distribution path. A tracked update uses the
tool's saved installer and capture settings. If it fails after cleanup, the
operation receipt still holds the prior record and any available new evidence.
Use [recovery](recovery.md) to examine that receipt before retrying.
