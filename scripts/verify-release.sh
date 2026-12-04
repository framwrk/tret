#!/usr/bin/env bash
# Verifies the merged release artifact set in dist/ before the release job runs
# `gh release create`: every supported target's assets are present, checksums.txt
# covers and matches each of them, and each archive carries the members
# `scripts/install.sh` extracts. Run `scripts/build.sh` (or the release workflow's
# build job) first.
#
# The target list below mirrors the release workflow's build matrix and the asset
# list its `gh release create` publishes; keep the three in step.
#
# Usage: bash scripts/verify-release.sh [dist-dir]   (default: dist)
set -euo pipefail

DIST="${1:-dist}"
TARGETS=("darwin-arm64" "darwin-x64" "linux-arm64" "linux-x64")

fail() {
  echo "verify-release.sh: FAIL: $1" >&2
  exit 1
}

if command -v sha256sum >/dev/null 2>&1; then
  HASH() { sha256sum "$@"; }
else
  HASH() { shasum -a 256 "$@"; }
fi

[ -d "$DIST" ] || fail "no artifact directory: $DIST"
[ -f "$DIST/checksums.txt" ] || fail "no checksum manifest: $DIST/checksums.txt"

# Every target ships its raw binary and its archive; Linux targets also ship the
# standalone fanotify helper that the release publishes for direct download. The
# install script decides whether a release has a helper from this manifest entry,
# so a release missing it installs no helper at all.
for target in "${TARGETS[@]}"; do
  os="${target%-*}"
  assets=("tret-$target" "tret-$target.tar.gz")
  if [ "$os" = "linux" ]; then
    assets+=("tret-fanotify-$target")
  fi
  for asset in "${assets[@]}"; do
    [ -f "$DIST/$asset" ] || fail "missing asset: $asset"
  done
done

allowed=()
for target in "${TARGETS[@]}"; do
  allowed+=("tret-$target" "tret-$target.tar.gz")
  case "$target" in linux-*) allowed+=("tret-fanotify-$target");; esac
done
while read -r digest name extra; do
  [[ "$digest" =~ ^[0-9a-f]{64}$ ]] && [ -z "$extra" ] || fail "malformed checksum line"
  match=0
  for asset in "${allowed[@]}"; do [ "$asset" != "$name" ] || match=1; done
  [ "$match" = 1 ] || fail "unexpected checksum asset: $name"
done <"$DIST/checksums.txt"

for name in "${allowed[@]}"; do
  file="$DIST/$name"
  [ ! -L "$file" ] || fail "asset is a symbolic link: $name"
  expected="$(awk -v asset="$name" '$2 == asset { print $1 }' "$DIST/checksums.txt")"
  actual="$(HASH "$file" | cut -d' ' -f1)"
  [ "$expected" = "$actual" ] || fail "missing, duplicate, or mismatched checksum for $name"
done

for target in "${TARGETS[@]}"; do
  archive="$DIST/tret-$target.tar.gz"
  members="$(tar -tzf "$archive" | LC_ALL=C sort)" || fail "unreadable archive: $target"
  expected_members="tret"
  case "$target" in linux-*) expected_members="$(printf '%s\n%s' tret tret-fanotify)";; esac
  [ "$members" = "$expected_members" ] || fail "unexpected archive members: $target"
  tar -tvzf "$archive" | awk 'substr($0, 1, 1) != "-" { exit 1 }' || fail "non-regular archive member: $target"
  for member in $expected_members; do
    raw="$DIST/$member-$target"
    expected="$(HASH "$raw" | cut -d' ' -f1)"
    actual="$(tar -xOzf "$archive" "$member" | HASH | cut -d' ' -f1)"
    [ "$actual" = "$expected" ] || fail "archive and raw asset differ: $member-$target"
  done
done

echo "verify-release.sh: OK - all ${#TARGETS[@]} targets and their checksums verified in $DIST"
