#!/usr/bin/env bash
# Privileged end-to-end check for Tret (capture plan D8, verification item V5).
#
# It drives the shipped binary through root installs with and without the packaged experimental
# fanotify helper present. Both must select linux-strace, carry privilege root and own the fixture.
# The first run also verifies an unprivileged dry-run preserves root-owned files and reports sudo,
# then checks an explicitly root uninstall removes the fixture and record. The second puts a
# launch-detecting wrapper around the packaged helper and verifies it is never invoked, even with
# TRET_FANOTIFY set. This does not test or claim fanotify event fidelity.
#
# The fixture installer is served over loopback HTTP and every `tret` run gets its own temporary
# HOME, so no real user state is touched. Each run uses its own unique fixture path under /opt, and
# the trap removes every fixture path and temporary HOME even when a step fails.
#
# The script skips with exit 0 (and a "skipped" message) on a host that cannot run it: a non-Linux
# host, an already-root process (the dry-run has to come from a non-root user), a host without sudo,
# a host whose sudo needs a password, and a host without bun. Set
# TRET_ACCEPTANCE_STRICT=1 to make missing prerequisites fatal.
#
# Usage:
#   bash scripts/privileged-e2e.sh                     # uses dist/tret-linux-<arch>
#   TRET_BIN=/path/to/tret bash scripts/privileged-e2e.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CHECK="$ROOT/scripts/privileged-e2e-check.ts"
TOOL="tret-e2e-tool"

skip() {
  [ "${TRET_ACCEPTANCE_STRICT:-0}" != 1 ] || fail "$1 (required in strict mode)"
  echo "privileged-e2e.sh: skipped: $1"
  exit 0
}

fail() {
  echo "privileged-e2e.sh: FAIL: $1" >&2
  exit 1
}

[ "$(uname -s)" = "Linux" ] || skip "not a Linux host (this check needs Linux)"
[ "$(id -u)" -ne 0 ] || skip "already running as root; the dry-run must come from a non-root user"
command -v sudo >/dev/null 2>&1 || skip "sudo is not installed"
sudo -n true >/dev/null 2>&1 || skip "sudo needs a password; this check needs passwordless sudo"
BUN="$(command -v bun || true)"
[ -n "$BUN" ] || skip "bun is not on PATH (the fixture server and the assertions need it)"
[ -f "$CHECK" ] || fail "missing $CHECK"

case "$(uname -m)" in
  aarch64 | arm64) ARCH="arm64" ;;
  x86_64 | amd64) ARCH="x64" ;;
  *) skip "unsupported architecture: $(uname -m)" ;;
esac

if [ -n "${TRET_BIN:-}" ]; then
  BIN="$(readlink -f "$TRET_BIN")"
else
  BIN="$ROOT/dist/tret-linux-$ARCH"
fi
[ -x "$BIN" ] || fail "missing $BIN; run 'bash scripts/build.sh linux-$ARCH' first"

# Stage the packaged development helper for the default-selection regression. A script-level
# TRET_FANOTIFY override may locate the input artifact, but the product must ignore it.
HELPER_SOURCE="${TRET_FANOTIFY:-}"
if [ -z "$HELPER_SOURCE" ] && [ -x "$(dirname "$BIN")/tret-fanotify" ]; then
  HELPER_SOURCE="$(dirname "$BIN")/tret-fanotify"
fi
if [ -z "$HELPER_SOURCE" ] && [ -x "$ROOT/dist/tret-fanotify-linux-$ARCH" ]; then
  HELPER_SOURCE="$ROOT/dist/tret-fanotify-linux-$ARCH"
fi
[ -n "$HELPER_SOURCE" ] ||
  fail "no tret-fanotify helper found; run 'bash scripts/build.sh linux-$ARCH' or set TRET_FANOTIFY"
HELPER_SOURCE="$(readlink -f "$HELPER_SOURCE")"
[ -f "$HELPER_SOURCE" ] && [ -x "$HELPER_SOURCE" ] || fail "$HELPER_SOURCE is not an executable file"

# Unique fixture paths under /opt for this invocation, one per run. They are never shared system
# paths, the trap removes them, and the fixture installer refuses to write anywhere else.
RUN_ID="$$-$RANDOM"
FIXTURE_STRACE="/opt/tret-e2e-strace-$RUN_ID"
FIXTURE_FANOTIFY="/opt/tret-e2e-fanotify-$RUN_ID"
[ ! -e "$FIXTURE_STRACE" ] || fail "$FIXTURE_STRACE already exists; remove it and retry"
[ ! -e "$FIXTURE_FANOTIFY" ] || fail "$FIXTURE_FANOTIFY already exists; remove it and retry"

WORK="$(mktemp -d)"
HOME_STRACE="$WORK/home-strace"
HOME_FANOTIFY="$WORK/home-fanotify"
SERVER_PID=""

cleanup() {
  if [ -n "$SERVER_PID" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  # The fixtures and the root steps' files in the temporary HOMEs are root-owned, so the trap
  # removes them as root. The trap runs on failure too, so a failed check leaves nothing behind.
  sudo -n rm -rf -- "$FIXTURE_STRACE" "$FIXTURE_FANOTIFY" "$HOME_STRACE" "$HOME_FANOTIFY" 2>/dev/null || true
  rm -rf -- "$WORK"
}
trap cleanup EXIT

mkdir -p "$HOME_STRACE" "$HOME_FANOTIFY"

# First run: no adjacent helper. The CLI must choose strace independent of packaged helpers.
STRACE_BIN_DIR="$WORK/strace-bin"
mkdir -p "$STRACE_BIN_DIR"
cp -- "$BIN" "$STRACE_BIN_DIR/tret"
chmod 755 "$STRACE_BIN_DIR/tret"
STRACE_BIN="$STRACE_BIN_DIR/tret"

# A copy of the packaged binary with the packaged helper beside it, matching the release archive.
FANOTIFY_BIN_DIR="$WORK/fanotify-bin"
mkdir -p "$FANOTIFY_BIN_DIR"
cp -- "$BIN" "$FANOTIFY_BIN_DIR/tret"
cp -- "$HELPER_SOURCE" "$FANOTIFY_BIN_DIR/tret-fanotify-real"
cat >"$FANOTIFY_BIN_DIR/tret-fanotify" <<'EOF'
#!/usr/bin/env bash
printf called > "$TRET_HELPER_SENTINEL"
exec "$(dirname "$0")/tret-fanotify-real" "$@"
EOF
chmod 755 "$FANOTIFY_BIN_DIR/tret" "$FANOTIFY_BIN_DIR/tret-fanotify" "$FANOTIFY_BIN_DIR/tret-fanotify-real"
FANOTIFY_BIN="$FANOTIFY_BIN_DIR/tret"

# Exercise actual openat2 exclusive creation and exchange syscalls with the runner's existing Bun and libc.
cat >"$WORK/exchange.ts" <<'EOF'
import { dlopen } from "bun:ffi";
import { closeSync, fchmodSync, writeSync } from "node:fs";
const library = dlopen("libc.so.6", {
  renameat2: { args: ["i32", "ptr", "i32", "ptr", "u32"], returns: "i32" },
  dup: { args: ["i32"], returns: "i32" },
  open: { args: ["ptr", "i32", "i32"], returns: "i32" },
  fchdir: { args: ["i32"], returns: "i32" },
  syscall: { args: ["i64", "i32", "ptr", "ptr", "u64"], returns: "i64" },
});
try {
  // openat2 is syscall 437 on both supported Linux architectures; how is three u64 fields.
  const parent = process.argv[3].slice(0, process.argv[3].lastIndexOf("/"));
  const O_DIRECTORY = process.arch === "arm64" ? 0x4000 : 0x10000;
  const anonymousHow = new BigUint64Array([BigInt(0x400002 | O_DIRECTORY), 0o600n, 0n]);
  const anonymous = Number(library.symbols.syscall(437, -100, Buffer.from(parent + "\0"), anonymousHow, 24));
  if (anonymous < 0) throw new Error("fixture unnamed temporary open failed");
  const anonymousAlias = library.symbols.dup(anonymous);
  if (anonymousAlias < 0) throw new Error("fixture temporary dup failed");
  try { writeSync(anonymousAlias, "anonymous bytes"); fchmodSync(anonymousAlias, 0o600); }
  finally { closeSync(anonymousAlias); closeSync(anonymous); }
  const directory = library.symbols.open(Buffer.from(parent + "\0"), 0x200000 | O_DIRECTORY, 0);
  if (directory < 0) throw new Error("fixture O_PATH directory open failed");
  const directoryAlias = library.symbols.dup(directory);
  closeSync(directory);
  if (directoryAlias < 0) throw new Error("fixture O_PATH dup failed");
  try { if (library.symbols.fchdir(directoryAlias) !== 0) throw new Error("fixture fchdir failed"); }
  finally { closeSync(directoryAlias); }
  const how = new BigUint64Array([0xc1n, 0o755n, 0n]);
  const fd = Number(library.symbols.syscall(437, -100, Buffer.from(process.argv[3].slice(process.argv[3].lastIndexOf("/") + 1) + "\0"), how, 24));
  if (fd < 0) throw new Error("fixture openat2 exclusive creation failed");
  try { writeSync(fd, "#!/bin/sh\necho exchange-peer\n"); fchmodSync(fd, 0o755); }
  finally { closeSync(fd); }
  const result = library.symbols.renameat2(-100, Buffer.from(process.argv[2] + "\0"), -100, Buffer.from(process.argv[3] + "\0"), 2);
  if (result !== 0) throw new Error("fixture RENAME_EXCHANGE failed");
} finally { library.close(); }
EOF

# The fixture installer. It runs as root (the whole install runs as root), so the file it writes is
# root-owned: the case the plan's D8 decision is about. It reads the run's fixture root from the
# environment and refuses any path outside the check's own /opt/tret-e2e-* namespace.
cat >"$WORK/install.sh" <<EOF
#!/bin/sh
set -eu
case "\${E2E_FIXTURE_ROOT:-}" in
  /opt/tret-e2e-*) ;;
  *) echo "fixture: refusing an unexpected root: \${E2E_FIXTURE_ROOT:-<unset>}" >&2; exit 1 ;;
esac
mkdir -p "\$E2E_FIXTURE_ROOT/bin/inner"
ln -s "\$E2E_FIXTURE_ROOT/bin/inner" "\$E2E_FIXTURE_ROOT/route"
set -C
# The kernel follows route before ..; the compiled capture must own bin/$TOOL, not the lexical root/$TOOL.
printf '#!/bin/sh\necho $TOOL\n' >"\$E2E_FIXTURE_ROOT/route/../$TOOL"
chmod 755 "\$E2E_FIXTURE_ROOT/bin/$TOOL"
"$BUN" "$WORK/exchange.ts" "\$E2E_FIXTURE_ROOT/bin/$TOOL" "\$E2E_FIXTURE_ROOT/bin/$TOOL-exchange-peer"
EOF

# A loopback server for the fixture installer. `tret install` only accepts http(s) URLs with a dotted
# host, so 127.0.0.1 is used rather than localhost. The port is chosen by the OS (port 0).
cat >"$WORK/serve.ts" <<'EOF'
const script = await Bun.file(process.argv[2]!).text();
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => new Response(script, { headers: { "content-type": "text/plain; charset=utf-8" } }),
});
console.log(server.port);
EOF

"$BUN" "$WORK/serve.ts" "$WORK/install.sh" >"$WORK/port" 2>"$WORK/serve.log" &
SERVER_PID=$!
PORT=""
for _ in $(seq 1 100); do
  PORT="$(head -n 1 "$WORK/port" 2>/dev/null || true)"
  [ -n "$PORT" ] && break
  sleep 0.1
done
[ -n "$PORT" ] || fail "the fixture server did not start: $(cat "$WORK/serve.log")"
URL="http://127.0.0.1:$PORT/install.sh"

# The real user's records file must not change: every `tret` run below runs with a temporary HOME.
REAL_RECORDS="${HOME:-}/.tret/records.json"
REAL_RECORDS_BEFORE="absent"
if [ -f "$REAL_RECORDS" ]; then REAL_RECORDS_BEFORE="$(sha256sum "$REAL_RECORDS" | cut -d' ' -f1)"; fi

# Runs the fixture install as root with a temporary HOME and the run's own fixture root. The
# observe root exists for a deterministic pre-install baseline and stays empty until the installer.
install_fixture() {
  local label="$1" home="$2" root="$3" bin="$4"
  sudo -n mkdir -p -- "$root" || return 1
  sudo -n env HOME="$home" PATH="$PATH" E2E_FIXTURE_ROOT="$root" TRET_FANOTIFY="$FANOTIFY_BIN_DIR/tret-fanotify" TRET_HELPER_SENTINEL="$WORK/helper-called" \
    "$bin" install "$URL" --yes --observe "$root" >"$WORK/$label-install.log" 2>&1
}

inspect_capture() {
  local label="$1" home="$2" name="$3" entry="$4" backend="$5" completeness="${6:-}"
  sudo -n env HOME="$home" "$BIN" inspect "$name" --json >"$WORK/$label-inspect.json" ||
    fail "tret inspect $name failed in the $label run"
  "$BUN" "$CHECK" capture "$name" "$entry" "$backend" "$completeness" <"$WORK/$label-inspect.json" ||
    fail "the $label run did not select capture.backend $backend"
}

# The first binary has no adjacent helper and its HOME is empty. The explicit helper override
# still points at the instrumented helper and must be ignored, just as in the helper-present run.
[ ! -e "$STRACE_BIN_DIR/tret-fanotify" ] || fail "$STRACE_BIN_DIR unexpectedly contains a helper"
[ ! -e "$HOME_STRACE/.tret/bin/tret-fanotify" ] || fail "the strace HOME unexpectedly contains a helper"

echo "privileged-e2e.sh: [strace] 1/4 installing the fixture as root"
set +e
install_fixture strace "$HOME_STRACE" "$FIXTURE_STRACE" "$STRACE_BIN"
STRACE_INSTALL_STATUS=$?
set -e
[ "$STRACE_INSTALL_STATUS" -eq 0 ] || {
  cat "$WORK/strace-install.log" >&2
  fail "the root install exited $STRACE_INSTALL_STATUS"
}
STRACE_ENTRY="$FIXTURE_STRACE/bin/$TOOL"
[ -f "$STRACE_ENTRY" ] || {
  cat "$WORK/strace-install.log" >&2
  fail "the root install did not create $STRACE_ENTRY"
}
[ "$(stat -c %u "$STRACE_ENTRY")" = "0" ] || fail "$STRACE_ENTRY is not owned by root"

echo "privileged-e2e.sh: [strace] 2/4 the record must be root-privileged, own the file, and report linux-strace"
STRACE_NAME="$(sudo -n env HOME="$HOME_STRACE" "$BIN" list --json | "$BUN" "$CHECK" name)" || {
  cat "$WORK/strace-install.log" >&2
  fail "the root install did not record exactly one tool"
}
inspect_capture strace "$HOME_STRACE" "$STRACE_NAME" "$STRACE_ENTRY" linux-strace
"$BUN" "$CHECK" installed "$STRACE_NAME" "$STRACE_ENTRY" <"$WORK/strace-inspect.json" ||
  fail "the record is not a root-privileged record that owns $STRACE_ENTRY"

# Hand the temporary HOME to the invoking user so the non-root dry-run can read the records the root
# run wrote and write its own run log. The records describe the same HOME the root run used, so this
# models one user who installed with sudo and then uninstalls without it.
sudo -n chown -R "$(id -u):$(id -g)" "$HOME_STRACE"

# Capture is observation, including a complete strace window. Explicitly approve only the fixture
# objects with the shipped binary before proving privileged planning/application.
sudo -n env HOME="$HOME_STRACE" "$BIN" approve "$STRACE_NAME" "$STRACE_ENTRY" --remove --yes --json >"$WORK/approve-file.json"
sudo -n env HOME="$HOME_STRACE" "$BIN" approve "$STRACE_NAME" "$FIXTURE_STRACE/bin/$TOOL-exchange-peer" --remove --yes --json >"$WORK/approve-peer.json"
sudo -n env HOME="$HOME_STRACE" "$BIN" approve "$STRACE_NAME" "$FIXTURE_STRACE/bin" --remove --yes --json >"$WORK/approve-dir.json"
sudo -n env HOME="$HOME_STRACE" "$BIN" approve "$STRACE_NAME" "$FIXTURE_STRACE/bin/inner" --remove --yes --json >"$WORK/approve-inner.json"
sudo -n env HOME="$HOME_STRACE" "$BIN" approve "$STRACE_NAME" "$FIXTURE_STRACE/route" --remove --yes --json >"$WORK/approve-route.json"
# Root's approval writes fresh private metadata; return that metadata to the same invoking user.
sudo -n chown -R "$(id -u):$(id -g)" "$HOME_STRACE"

echo "privileged-e2e.sh: [strace] 3/4 the non-root dry-run must report that sudo is required"
HOME="$HOME_STRACE" "$BIN" uninstall "$STRACE_NAME" --approved-only --dry-run >"$WORK/dry-run.log" 2>&1 || {
  cat "$WORK/dry-run.log" >&2
  fail "the non-root dry-run exited non-zero"
}
# `tret` prints its human lines to the controlling terminal when stdout is not one, so the message is
# read from the run log it keeps under the temporary HOME, not from the captured output.
DRY_RUN_LOG="$(ls -t "$HOME_STRACE"/.tret/logs/*-uninstall-*.log 2>/dev/null | head -n 1 || true)"
[ -n "$DRY_RUN_LOG" ] || fail "the non-root dry-run wrote no run log"
grep -Fq "some entries are root-owned; ask an administrator to reconcile them" "$DRY_RUN_LOG" || {
  cat "$WORK/dry-run.log" >&2
  fail "the non-root dry-run did not report that sudo is required"
}
HOME="$HOME_STRACE" "$BIN" uninstall "$STRACE_NAME" --approved-only --dry-run --json >"$WORK/dry-run.json" 2>"$WORK/dry-run-json.log" || {
  cat "$WORK/dry-run-json.log" >&2
  fail "the non-root dry-run exited non-zero"
}
"$BUN" "$CHECK" requires-sudo "$STRACE_NAME" "$STRACE_ENTRY" <"$WORK/dry-run.json" ||
  fail "the non-root dry-run plan does not require sudo for $STRACE_ENTRY"
[ -f "$STRACE_ENTRY" ] || fail "the non-root dry-run removed the root-owned $STRACE_ENTRY"

echo "privileged-e2e.sh: [strace] 4/4 the root uninstall must remove the root-owned file and drop the record"
STRACE_RECORDS_BEFORE_REFUSAL="$(sha256sum "$HOME_STRACE/.tret/records.json" | cut -d' ' -f1)"
set +e
HOME="$HOME_STRACE" "$BIN" uninstall "$STRACE_NAME" --approved-only --yes --json >"$WORK/unprivileged-refusal.json" 2>"$WORK/unprivileged-refusal.log"
STRACE_UNPRIVILEGED_STATUS=$?
set -e
[ "$STRACE_UNPRIVILEGED_STATUS" -eq 5 ] || fail "unprivileged apply must refuse before target changes (got $STRACE_UNPRIVILEGED_STATUS)"
[ -f "$STRACE_ENTRY" ] || fail "unprivileged refusal removed the root fixture"
[ "$(sha256sum "$HOME_STRACE/.tret/records.json" | cut -d' ' -f1)" = "$STRACE_RECORDS_BEFORE_REFUSAL" ] || fail "unprivileged refusal changed records"
sudo -n env HOME="$HOME_STRACE" PATH="$PATH" "$BIN" uninstall "$STRACE_NAME" --approved-only --yes --json >"$WORK/uninstall.json" \
  2>"$WORK/uninstall.log" || {
  cat "$WORK/uninstall.log" >&2
  fail "the root uninstall exited non-zero"
}
"$BUN" "$CHECK" removed "$STRACE_NAME" "$STRACE_ENTRY" <"$WORK/uninstall.json" ||
  fail "the root uninstall did not remove $STRACE_ENTRY"
[ ! -e "$STRACE_ENTRY" ] || fail "the root uninstall left $STRACE_ENTRY in place"
sudo -n env HOME="$HOME_STRACE" "$BIN" list --json >"$WORK/list.json" ||
  fail "tret list failed after the root uninstall"
"$BUN" "$CHECK" dropped "$STRACE_NAME" "$STRACE_ENTRY" <"$WORK/list.json" ||
  fail "the root uninstall left the record tracked"

echo "privileged-e2e.sh: [helper-present] root must still use strace with a packaged helper adjacent"
set +e
install_fixture helper-present "$HOME_FANOTIFY" "$FIXTURE_FANOTIFY" "$FANOTIFY_BIN"
HELPER_INSTALL_STATUS=$?
set -e
[ "$HELPER_INSTALL_STATUS" -eq 0 ] || {
  cat "$WORK/helper-present-install.log" >&2
  fail "the helper-present root install exited $HELPER_INSTALL_STATUS"
}
[ ! -e "$WORK/helper-called" ] || fail "the CLI executed the unverified fanotify helper by default"
FANOTIFY_ENTRY="$FIXTURE_FANOTIFY/bin/$TOOL"
FANOTIFY_NAME="$(sudo -n env HOME="$HOME_FANOTIFY" "$BIN" list --json | "$BUN" "$CHECK" name)" || {
  cat "$WORK/helper-present-install.log" >&2
  fail "the helper-present root install did not record exactly one tool"
}
inspect_capture helper-present "$HOME_FANOTIFY" "$FANOTIFY_NAME" "$FANOTIFY_ENTRY" linux-strace
"$BUN" "$CHECK" installed "$FANOTIFY_NAME" "$FANOTIFY_ENTRY" <"$WORK/helper-present-inspect.json" ||
  fail "the helper-present root install did not retain a root-privileged strace fixture"
echo "privileged-e2e.sh: helper presence and TRET_FANOTIFY did not change the strace default"

# The shipped binary must persist a real strace prefix before the foreground program exits.
# This helper uses only its own temporary HOME/scope and verifies recovery after SIGKILL.
sudo -n "$BUN" "$ROOT/scripts/live-capture-e2e.ts" "$BIN" ||
  fail "compiled live checkpoint, foreground lease, or interrupted recovery failed"

if [ "$REAL_RECORDS_BEFORE" = "absent" ]; then
  [ ! -e "$REAL_RECORDS" ] || fail "the run wrote $REAL_RECORDS outside the temporary HOME"
else
  REAL_RECORDS_AFTER="$(sha256sum "$REAL_RECORDS" | cut -d' ' -f1)"
  [ "$REAL_RECORDS_AFTER" = "$REAL_RECORDS_BEFORE" ] || fail "the run changed $REAL_RECORDS"
fi

echo "privileged-e2e.sh: passed"
