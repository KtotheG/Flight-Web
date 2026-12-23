#!/usr/bin/env bash
# Mechanical Fail-Closed Gate: regression-proof-gate.sh (v4.5 Final, corrected — Red-Before-Green Proof)
# Runs a bug-fix regression test command against the BASE commit (MUST FAIL — red)
# and against the CANDIDATE commit (MUST PASS — green) in clean git worktrees.
# Rejects fake/always-passing tests.
# Corrected: a base "red" that is only an import/collection error (ModuleNotFoundError, ImportError,
# unittest "Failed to import", pytest collection errors, missing command) is NOT proof that the test
# reproduces the bug, and is rejected. The base failure must be a genuine test failure/assertion.
set -euo pipefail

BASE_REF="${1:?Usage: regression-proof-gate.sh <base-ref> <head-ref> <test-file> <test-cmd>}"
HEAD_REF="${2:?missing head-ref}"
TEST_FILE="${3:?missing test-file}"
TEST_CMD="${4:?missing test-cmd}"

WT_BASE="$(mktemp -d)"
WT_HEAD="$(mktemp -d)"
BASE_LOG="$(mktemp)"; HEAD_LOG="$(mktemp)"
cleanup() {
  git worktree remove --force "$WT_BASE" >/dev/null 2>&1 || true
  git worktree remove --force "$WT_HEAD" >/dev/null 2>&1 || true
  rm -rf "$WT_BASE" "$WT_HEAD" "$BASE_LOG" "$HEAD_LOG"
}
trap cleanup EXIT

git worktree add --detach -q "$WT_BASE" "$BASE_REF"
git worktree add --detach -q "$WT_HEAD" "$HEAD_REF"

if [[ ! -f "$WT_HEAD/$TEST_FILE" ]]; then
  echo "FAIL: test file not found in candidate commit: $TEST_FILE" >&2
  exit 1
fi

mkdir -p "$WT_BASE/$(dirname "$TEST_FILE")"
cp "$WT_HEAD/$TEST_FILE" "$WT_BASE/$TEST_FILE"

set +e
(cd "$WT_BASE" && bash -c "$TEST_CMD") >"$BASE_LOG" 2>&1
RC_BASE=$?
set -e
if [[ "$RC_BASE" -eq 0 ]]; then
  echo "FAIL: fake/always-passing test detected ($TEST_FILE passed on BASE $BASE_REF; must FAIL red on base)." >&2
  exit 1
fi

IMPORT_ERR_RX='ModuleNotFoundError|ImportError|Failed to import test module|errors during collection|ERROR collecting|Cannot find module|cannot find module|SyntaxError|command not found|No such file or directory'
if grep -Eq "$IMPORT_ERR_RX" "$BASE_LOG" || [[ "$RC_BASE" -eq 126 || "$RC_BASE" -eq 127 ]]; then
  echo "FAIL: base run failed with an import/collection/setup error (rc=$RC_BASE), not a reproduced bug. Red-before-green proof requires a genuine test failure on base." >&2
  grep -E "$IMPORT_ERR_RX" "$BASE_LOG" | head -3 >&2 || true
  exit 1
fi
if ! grep -Eqi 'FAILED|AssertionError|assert|failure|not ok' "$BASE_LOG"; then
  echo "FAIL: base run failed (rc=$RC_BASE) but shows no genuine test failure/assertion output; cannot prove the bug is reproduced." >&2
  tail -5 "$BASE_LOG" >&2 || true
  exit 1
fi

set +e
(cd "$WT_HEAD" && bash -c "$TEST_CMD") >"$HEAD_LOG" 2>&1
RC_HEAD=$?
set -e
if [[ "$RC_HEAD" -ne 0 ]]; then
  echo "FAIL: regression test failed on candidate $HEAD_REF (rc=$RC_HEAD; must PASS green)." >&2
  tail -5 "$HEAD_LOG" >&2 || true
  exit 1
fi

echo "OK: red-before-green regression proof verified (base_rc=$RC_BASE genuine failure, head_rc=0 for $TEST_FILE)."
