# Artifact acceptance

Run `bun scripts/artifact-acceptance.ts <compiled-tret>` on a supported platform.
The fixture uses loopback HTTP and a disposable home. Its expected manifests
declare file names, bytes, modes, and link text independently of capture.
It checks installation, explicitly approved restoration, and preservation of
an unrelated sentinel and subsequent user data. It prints the backend, elapsed
time, and observed cleanup results.

Set `TRET_ACCEPTANCE_STRICT=1` for the required native lane. On Linux this
requires strace capture. macOS uses heuristic capture with explicit consent.
The broader Linux and privileged scripts belong on disposable native runners.
