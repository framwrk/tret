#!/usr/bin/env bash
# Installs the latest tret release binary to ~/.tret/bin/tret and links it as
# ~/.local/bin/tret. Shell rc files are never touched. Never asks for a
# password. Supports macOS and Linux on arm64 and x64.
set -euo pipefail

REPO="framwrk/tret"
INSTALL_DIR="$HOME/.tret/bin"

# Map the running platform to its release artifact. `uname -s` is Darwin or
# Linux; `uname -m` is arm64 or x86_64 on macOS and aarch64 or x86_64 on Linux.
case "$(uname -s)" in
  Darwin) OS="darwin" ;;
  Linux) OS="linux" ;;
  *)
    echo "tret supports macOS and Linux only (found: $(uname -s))." >&2
    exit 1
    ;;
esac
case "$(uname -m)" in
  arm64 | aarch64) ARCH="arm64" ;;
  x86_64 | amd64) ARCH="x64" ;;
  *)
    echo "tret supports arm64 and x64 only (found: $(uname -m))." >&2
    exit 1
    ;;
esac

BINARY="tret-$OS-$ARCH"
ARCHIVE="$BINARY.tar.gz"

# $HASH prints a file's SHA-256 with the tool available on this platform:
# sha256sum ships on Linux, shasum on macOS. Both print `<hash>  <file>`.
if command -v sha256sum >/dev/null 2>&1; then
  HASH() { sha256sum "$@"; }
else
  HASH() { shasum -a 256 "$@"; }
fi

NAME="tret"
DEST="$INSTALL_DIR/$NAME"

# The privileged Linux capture helper (plan 02 item 3) ships beside the binary
# in Linux archives; Linux releases list its checksum in checksums.txt.
HELPER_NAME="tret-fanotify"
HELPER_DEST="$INSTALL_DIR/$HELPER_NAME"

# The command lives on PATH through a symlink in ~/.local/bin, the way the
# pro tools do it: one standard, user-writable directory that is almost
# always already on PATH, so no shell rc file ever needs editing.
LINK_DIR="$HOME/.local/bin"
LINK="$LINK_DIR/$NAME"

# Make sure $LINK is a symlink to $DEST. Leaves a foreign file or symlink at
# the link path alone and says so.
ensure_link() {
  if [ -L "$LINK" ] && [ "$(readlink "$LINK" || true)" = "$DEST" ]; then
    return 0
  fi
  if [ -e "$LINK" ] || [ -L "$LINK" ]; then
    echo "Note: $LINK already exists and is not a tret symlink - tret was not linked there." >&2
    return 1
  fi
  mkdir -p "$LINK_DIR" 2>/dev/null || {
    echo "$LINK_DIR could not be created." >&2
    return 1
  }
  ln -s "$DEST" "$LINK" || {
    echo "Could not create $LINK." >&2
    return 1
  }
}

EXISTING="$(command -v "$NAME" || true)"
if [ ! -x "$DEST" ] && [ -n "$EXISTING" ] && [ "$EXISTING" != "$DEST" ]; then
  echo "Note: a 'tret' command already exists at $EXISTING - this install takes priority only where $LINK_DIR comes first in your PATH."
fi

# Install without sudo: the target is user-writable. An unwritable target
# fails instead of falling back to sudo.
if [ -L "$HOME/.tret" ] || [ -L "$INSTALL_DIR" ]; then
  echo "Refusing an aliased installation directory." >&2
  exit 1
fi
if [ -d "$INSTALL_DIR" ] && [ ! -w "$INSTALL_DIR" ]; then
  echo "$INSTALL_DIR is not writable." >&2
  exit 1
fi
mkdir -p "$INSTALL_DIR" 2>/dev/null || {
  echo "$INSTALL_DIR could not be created." >&2
  exit 1
}

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

download() (
  local limit="$1" url="$2" output="$3"
  ulimit -S -f "$((limit / 1024))"
  curl -fsSL --connect-timeout 10 --max-time 120 --max-filesize "$limit" -o "$output" "$url"
  [ "$(wc -c <"$output")" -le "$limit" ]
)

asset_sha() {
  awk -v asset="$1" '$2 == asset {
    if (++n > 1 || length($1) != 64 || $1 !~ /^[0-9a-f]+$/) exit 1
    digest=$1
  } END { if (n == 1 && digest != "") print digest; else if (n != 0) exit 1 }' "$TMP/checksums.txt"
}

download 1048576 "https://api.github.com/repos/$REPO/releases" "$TMP/releases.json"
TAG="$( { grep -o '"tag_name"[[:space:]]*:[[:space:]]*"[^"]*"' "$TMP/releases.json" || true; } | sed -n '1p' | cut -d'"' -f4)"
TAG_PATTERN='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-([0-9]*[A-Za-z-][0-9A-Za-z-]*|0|[1-9][0-9]*)(\.([0-9]*[A-Za-z-][0-9A-Za-z-]*|0|[1-9][0-9]*))*)?$'
[[ "$TAG" =~ $TAG_PATTERN ]] || { echo "Invalid release tag for $REPO." >&2; exit 1; }
BASE="https://github.com/$REPO/releases/download/$TAG"
download 65536 "$BASE/checksums.txt" "$TMP/checksums.txt"
EXPECTED="$(asset_sha "$BINARY")"
[ -n "$EXPECTED" ] || { echo "No checksum entry for $BINARY in $TAG." >&2; exit 1; }
HELPER_SHA=""
if [ "$OS" = "linux" ]; then
  HELPER_SHA="$(asset_sha "tret-fanotify-$OS-$ARCH")"
fi

CURRENT="$INSTALL_DIR/current"
VERSIONS="$INSTALL_DIR/versions"

check_slot() {
  local path="$1" target="$2"
  if [ -L "$path" ]; then
    [ "$(readlink "$path")" = "$target" ] || { echo "Foreign link at $path." >&2; exit 1; }
  elif [ -e "$path" ] && [ ! -f "$path" ]; then
    echo "Unsupported destination at $path." >&2
    exit 1
  fi
}

check_slot "$DEST" "current/$NAME"
check_slot "$HELPER_DEST" "current/$HELPER_NAME"
if [ -L "$CURRENT" ]; then
  previous="$(readlink "$CURRENT")"
  [[ "$previous" =~ ^versions/(release|legacy)\.[a-zA-Z0-9]+$ ]] &&
    [ -d "$INSTALL_DIR/$previous" ] && [ ! -L "$INSTALL_DIR/$previous" ] ||
    { echo "Unrecognized activation link at $CURRENT." >&2; exit 1; }
  for member in "$NAME" "$HELPER_NAME"; do
    path="$INSTALL_DIR/$member"
    if [ -f "$path" ] && [ ! -L "$path" ]; then
      cmp -s "$path" "$INSTALL_DIR/$previous/$member" ||
        { echo "Foreign file at $path." >&2; exit 1; }
    fi
  done
elif [ -e "$CURRENT" ]; then
  echo "Foreign entry at $CURRENT." >&2
  exit 1
fi
[ ! -L "$VERSIONS" ] || { echo "Foreign link at $VERSIONS." >&2; exit 1; }

if [ -f "$DEST" ] && [ -x "$DEST" ] && [ "$(HASH "$DEST" | cut -d' ' -f1)" = "$EXPECTED" ]; then
  if { [ -z "$HELPER_SHA" ] && [ ! -e "$HELPER_DEST" ]; } ||
     { [ -n "$HELPER_SHA" ] && [ -x "$HELPER_DEST" ] && [ "$(HASH "$HELPER_DEST" | cut -d' ' -f1)" = "$HELPER_SHA" ]; }; then
    ensure_link || exit 1
    echo "tret is already up to date at $DEST (release $TAG)."
    exit 0
  fi
fi

archive_sha="$(asset_sha "$ARCHIVE")"
[ -n "$archive_sha" ] || { echo "No checksum entry for $ARCHIVE." >&2; exit 1; }
download 268435456 "$BASE/$ARCHIVE" "$TMP/$ARCHIVE"
[ "$(HASH "$TMP/$ARCHIVE" | cut -d' ' -f1)" = "$archive_sha" ] ||
  { echo "Archive checksum failed for $ARCHIVE." >&2; exit 1; }
members="$(tar -tzf "$TMP/$ARCHIVE" | LC_ALL=C sort)"
expected_members="$NAME"
[ -z "$HELPER_SHA" ] || expected_members="$(printf '%s\n%s' "$NAME" "$HELPER_NAME")"
[ "$members" = "$expected_members" ] || { echo "Unexpected archive members." >&2; exit 1; }
tar -tvzf "$TMP/$ARCHIVE" | awk 'substr($0, 1, 1) != "-" { exit 1 }'
mkdir -p "$VERSIONS"
release="$(mktemp -d "$VERSIONS/release.XXXXXXXX")"

extract_verified() (
  local member="$1" expected="$2"
  ulimit -S -f 262144
  tar -xOzf "$TMP/$ARCHIVE" "$member" >"$release/$member"
  [ "$(HASH "$release/$member" | cut -d' ' -f1)" = "$expected" ]
  chmod 755 "$release/$member"
)
extract_verified "$NAME" "$EXPECTED"
[ -z "$HELPER_SHA" ] || extract_verified "$HELPER_NAME" "$HELPER_SHA"
ensure_link || exit 1

publish_link() {
  local target="$1" path="$2"
  local stage
  stage="$(mktemp -d "$INSTALL_DIR/.activation.XXXXXXXX")"
  ln -s "$target" "$stage/link"
  if [ "$OS" = "darwin" ]; then
    mv -fh "$stage/link" "$path"
  else
    mv -fT "$stage/link" "$path"
  fi
  rmdir "$stage"
}

if [ ! -L "$CURRENT" ] && { [ -f "$DEST" ] || [ -f "$HELPER_DEST" ]; }; then
  legacy="$(mktemp -d "$VERSIONS/legacy.XXXXXXXX")"
  [ ! -f "$DEST" ] || cp -p "$DEST" "$legacy/$NAME"
  [ ! -f "$HELPER_DEST" ] || cp -p "$HELPER_DEST" "$legacy/$HELPER_NAME"
  publish_link "versions/${legacy##*/}" "$CURRENT"
fi

[ -L "$DEST" ] || publish_link "current/$NAME" "$DEST"
if [ -n "$HELPER_SHA" ] || [ -f "$HELPER_DEST" ]; then
  [ -L "$HELPER_DEST" ] || publish_link "current/$HELPER_NAME" "$HELPER_DEST"
fi
publish_link "versions/${release##*/}" "$CURRENT"

# Say what '$NAME' actually resolves to now, so the closing hints are truthful.
RESOLVED="$(command -v "$NAME" || true)"

if [ "$RESOLVED" = "$LINK" ]; then
  echo "$NAME installed to $DEST - run '$NAME' to start."
elif [ -n "$RESOLVED" ]; then
  echo "$NAME installed to $DEST ($LINK -> $DEST)."
  echo "Note: '$NAME' currently resolves to $RESOLVED - the new install wins only where $LINK_DIR comes first in your PATH."
else
  echo "$NAME installed to $DEST ($LINK -> $DEST)."
  case ":$PATH:" in
    *":$LINK_DIR:"*) ;;
    *)
      echo "Note: $LINK_DIR is not on this shell's PATH - add it to your shell profile to use '$NAME'."
      ;;
  esac
fi
