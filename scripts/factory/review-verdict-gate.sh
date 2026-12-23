#!/usr/bin/env bash
# Mechanical Fail-Closed Gate: review-verdict-gate.sh (v4.5 Final, corrected)
# Reads the REAL pull-request reviews from GitHub (gh api) and requires an allowlisted independent
# reviewer login + exact head SHA binding + a structured "VERDICT: CLEAR" line.
# A handwritten verdict file or a self-declared "authenticated": true flag is NEVER trusted.
# Usage:
#   review-verdict-gate.sh --github-repo <owner/repo> --pr <n> --head <sha> --reviewers <csv> [--reviews-json <fixture>]
#   --reviews-json is accepted ONLY when FACTORY_TEST_FIXTURE=1 (offline test suites); never in production.
set -euo pipefail

REPO=""; PR=""; HEAD_SHA=""; REVIEWERS=""; FIXTURE=""
while (( $# > 0 )); do
  case "$1" in
    --github-repo) REPO="${2:?}"; shift 2 ;;
    --pr) PR="${2:?}"; shift 2 ;;
    --head) HEAD_SHA="${2:?}"; shift 2 ;;
    --reviewers) REVIEWERS="${2:?}"; shift 2 ;;
    --reviews-json) FIXTURE="${2:?}"; shift 2 ;;
    *) echo "FAIL: unknown or legacy argument '$1'. Handwritten verdict JSON files are not trusted; use --github-repo/--pr/--head/--reviewers." >&2; exit 2 ;;
  esac
done

if [[ -z "$REVIEWERS" ]]; then
  echo "FAIL: independent reviewer allowlist (--reviewers) is required" >&2; exit 2
fi
if [[ -z "$HEAD_SHA" || -z "$PR" ]]; then
  echo "FAIL: --pr and --head are required" >&2; exit 2
fi

TMP="$(mktemp)"; trap 'rm -f "$TMP"' EXIT
if [[ -n "$FIXTURE" ]]; then
  if [[ "${FACTORY_TEST_FIXTURE:-0}" != "1" ]]; then
    echo "FAIL: --reviews-json is a test-only fixture and is refused unless FACTORY_TEST_FIXTURE=1" >&2; exit 2
  fi
  cp "$FIXTURE" "$TMP"
else
  [[ -n "$REPO" ]] || { echo "FAIL: --github-repo is required" >&2; exit 2; }
  if ! gh api --paginate "repos/$REPO/pulls/$PR/reviews?per_page=100" --slurp > "$TMP.pages" 2>/dev/null; then
    echo "FAIL: could not read reviews from GitHub for $REPO#$PR (fail closed)" >&2; exit 1
  fi
  python3 -c 'import json,sys; pages=json.load(open(sys.argv[1])); json.dump([r for p in pages for r in p], open(sys.argv[2],"w"))' "$TMP.pages" "$TMP"
  rm -f "$TMP.pages"
  # Bind to the current PR head: the expected head must equal the live PR head.
  LIVE_HEAD="$(gh api "repos/$REPO/pulls/$PR" --jq .head.sha 2>/dev/null || true)"
  if [[ "$LIVE_HEAD" != "$HEAD_SHA" ]]; then
    echo "FAIL: expected head $HEAD_SHA is not the live PR head ($LIVE_HEAD)" >&2; exit 1
  fi
fi

GATE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
python3 - "$TMP" "$HEAD_SHA" "$REVIEWERS" "$GATE_DIR" <<'PY'
import json, sys
sys.path.insert(0, sys.argv[4])
from review_verdict import evaluate_reviews, parse_allowlist
reviews = json.load(open(sys.argv[1]))
if isinstance(reviews, dict):
    print('FAIL: reviews payload is not a list (handwritten verdict objects are not trusted)', file=sys.stderr)
    sys.exit(1)
ok, detail = evaluate_reviews(reviews, sys.argv[2], parse_allowlist(sys.argv[3]))
print(('OK: ' if ok else 'FAIL: ') + detail, file=sys.stdout if ok else sys.stderr)
sys.exit(0 if ok else 1)
PY
