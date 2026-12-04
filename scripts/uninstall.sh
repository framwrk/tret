#!/usr/bin/env bash
# Removes the tret binary and its ~/.local/bin symlink. Asks for
# confirmation first. Never asks for a password.
set -euo pipefail

INSTALL_DIR="$HOME/.tret/bin"
RECORDS="$HOME/.tret"

if [ -L "$RECORDS" ] || [ -L "$INSTALL_DIR" ]; then
  echo "Refusing an aliased installation directory." >&2
  exit 1
fi

DEST="$INSTALL_DIR/tret"
HELPER="$INSTALL_DIR/tret-fanotify"
LINK="$HOME/.local/bin/tret"

CURRENT="$INSTALL_DIR/current"
VERSIONS="$INSTALL_DIR/versions"
ACTIVE=""
if [ -L "$CURRENT" ]; then
  active_link="$(readlink "$CURRENT")"
  if [[ "$active_link" =~ ^versions/(release|legacy)\.[a-zA-Z0-9]+$ ]] &&
     [ ! -L "$VERSIONS" ] && [ ! -L "$INSTALL_DIR/$active_link" ] &&
     [ -d "$INSTALL_DIR/$active_link" ]; then
    ACTIVE="$INSTALL_DIR/$active_link"
  fi
fi

owned_slot() {
  local path="$1" expected="$2"
  if [ -L "$path" ]; then
    [ "$(readlink "$path")" = "$expected" ]
  elif [ -n "$ACTIVE" ]; then
    [ -f "$path" ] && [ -f "$ACTIVE/${path##*/}" ] &&
      cmp -s "$path" "$ACTIVE/${path##*/}"
  elif [ -e "$CURRENT" ] || [ -L "$CURRENT" ] || [ -e "$VERSIONS" ] || [ -L "$VERSIONS" ]; then
    return 1
  else
    [ -f "$path" ]
  fi
}

TO_REMOVE=()
if owned_slot "$DEST" "current/tret"; then TO_REMOVE+=("$DEST"); fi
if owned_slot "$HELPER" "current/tret-fanotify"; then TO_REMOVE+=("$HELPER"); fi
if [ -L "$LINK" ] && [ "$(readlink "$LINK")" = "$DEST" ]; then TO_REMOVE+=("$LINK"); fi
if [ -n "$ACTIVE" ]; then TO_REMOVE+=("$CURRENT"); fi

if [ "${#TO_REMOVE[@]}" -gt 0 ]; then
  if { true < /dev/tty; } 2>/dev/null; then
    printf "Remove %s? [y/N] " "${TO_REMOVE[*]}" > /dev/tty
    read -r ANSWER < /dev/tty || ANSWER=""
    case "$ANSWER" in
      y|Y|yes|Yes|YES)
        if owned_slot "$DEST" "current/tret"; then rm "$DEST"; echo "Removed $DEST"; fi
        if owned_slot "$HELPER" "current/tret-fanotify"; then rm "$HELPER"; echo "Removed $HELPER"; fi
        if [ -L "$LINK" ] && [ "$(readlink "$LINK")" = "$DEST" ]; then
          rm "$LINK"
          echo "Removed $LINK"
        fi
        if [ -n "$ACTIVE" ] && [ -L "$CURRENT" ] && [ "$(readlink "$CURRENT")" = "$active_link" ]; then
          rm "$CURRENT"
        fi
        ;;
      *)
        echo "Aborted. ${TO_REMOVE[*]} left in place."
        ;;
    esac
  else
    echo "No terminal to confirm with. Run this script interactively to remove ${TO_REMOVE[*]}." >&2
    exit 1
  fi
else
  echo "No recognized tret installation at $DEST."
fi

echo "Records and retained release files are under $RECORDS."
