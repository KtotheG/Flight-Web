#!/usr/bin/env bash
# Mechanical Fail-Closed Gate: exec-bit-check.sh (v4.1)
# Verifies every shell script under target gate dirs has git mode 100755 and on-disk +x.
# FAIL-CLOSED: exits non-zero if 0 scripts match target directories (empty-set check cannot pass silently).
set -euo pipefail

if (( $# > 0 )); then
  TARGET_DIRS=("$@")
else
  TARGET_DIRS=("toolbox" "scripts")
fi

FAIL=0
CHECKED=0

LS_OUT="$(git ls-files --stage -- "${TARGET_DIRS[@]}")"
while IFS= read -r line; do
  [[ -z "$line" ]] && continue
  mode="${line%% *}"
  path="${line#*$'\t'}"
  [[ "$path" == *.sh ]] || continue
  CHECKED=$((CHECKED + 1))
  if [[ "$mode" != "100755" ]]; then
    echo "FAIL: git mode is $mode (expected 100755) for $path" >&2
    FAIL=1
  fi
  if [[ ! -x "$path" ]]; then
    echo "FAIL: on-disk executable bit missing for $path" >&2
    FAIL=1
  fi
done <<<"$LS_OUT"

if (( CHECKED == 0 )); then
  echo "FAIL: 0 shell scripts matched target gate dirs (${TARGET_DIRS[*]}). Empty-set pass forbidden." >&2
  exit 1
fi

if (( FAIL != 0 )); then
  echo "Fix with: git update-index --chmod=+x <script.sh> && chmod +x <script.sh>" >&2
  exit 1
fi

echo "OK: verified 100755 +x on $CHECKED shell script(s)."
