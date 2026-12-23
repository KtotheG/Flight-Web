#!/usr/bin/env bash
# Mechanical Fail-Closed Gate: base-diff-gate.sh (v4.1)
# Verifies git diff --stat <base>..HEAD touches only expected files and catches stale-base PR bloat.
set -euo pipefail

BASE_REF="${1:?Usage: base-diff-gate.sh <base-ref> [max-files] [allow-regex]}"
MAX_FILES="${2:-25}"
ALLOW_REGEX="${3:-}"

if ! git rev-parse --verify "$BASE_REF" >/dev/null 2>&1; then
  echo "ERROR: base ref not found: $BASE_REF" >&2
  exit 2
fi

MERGE_BASE="$(git merge-base "$BASE_REF" HEAD)"
BASE_SHA="$(git rev-parse "$BASE_REF")"
if [[ "$MERGE_BASE" != "$BASE_SHA" ]]; then
  echo "FAIL: HEAD is behind $BASE_REF (merge-base $MERGE_BASE != $BASE_SHA). Rebase before opening PR." >&2
  exit 1
fi

DIFF_NAMES="$(git diff --name-only "$BASE_REF..HEAD")"
mapfile -t FILES <<<"$DIFF_NAMES"
if [[ -z "$DIFF_NAMES" ]]; then COUNT=0; else COUNT="${#FILES[@]}"; fi
echo "Diff summary ($BASE_REF..HEAD): $COUNT file(s) changed"
git diff --stat "$BASE_REF..HEAD"

if (( COUNT == 0 )); then
  echo "FAIL: empty diff against $BASE_REF" >&2
  exit 1
fi

if (( COUNT > MAX_FILES )); then
  echo "FAIL: $COUNT files exceeds MAX_FILES=$MAX_FILES (possible stale base or unbatched drift)." >&2
  exit 1
fi

if [[ -n "$ALLOW_REGEX" ]]; then
  BAD=0
  for f in "${FILES[@]}"; do
    if ! [[ "$f" =~ $ALLOW_REGEX ]]; then
      echo "FAIL: out-of-scope file in diff: $f (must match /$ALLOW_REGEX/)" >&2
      BAD=1
    fi
  done
  if (( BAD != 0 )); then exit 1; fi
fi

echo "OK: Base-Branch Diff Gate passed ($COUNT files within scope)."
