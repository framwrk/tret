#!/usr/bin/env bash
set -euo pipefail

tag="${1:-}"
pattern='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-([0-9]*[A-Za-z-][0-9A-Za-z-]*|0|[1-9][0-9]*)(\.([0-9]*[A-Za-z-][0-9A-Za-z-]*|0|[1-9][0-9]*))*)?$'
[[ "$tag" =~ $pattern ]] || { echo "invalid release tag" >&2; exit 1; }

commit="$(git rev-parse --verify "refs/tags/$tag^{commit}")"
[ "$commit" = "$(git rev-parse HEAD)" ] || { echo "release tag and checkout differ" >&2; exit 1; }
git merge-base --is-ancestor "$commit" refs/remotes/origin/main ||
  { echo "release commit is outside origin/main" >&2; exit 1; }
