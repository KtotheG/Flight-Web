#!/usr/bin/env bash
# Mechanical Fail-Closed Gate: round-cap-gate.sh (v4.1)
# Enforces the hard 2-round external review cap by ORIGINAL PR ID across all linked mirror PRs.
set -euo pipefail

LEDGER_FILE="${1:?Usage: round-cap-gate.sh <review-ledger.json> [max_rounds]}"
MAX_ROUNDS_OVERRIDE="${2:-2}"

if [[ ! -f "$LEDGER_FILE" ]]; then
  echo "FAIL: review ledger not found: $LEDGER_FILE" >&2
  exit 2
fi

python3 - "$LEDGER_FILE" "$MAX_ROUNDS_OVERRIDE" <<'PY'
import json, sys
from pathlib import Path
data = json.loads(Path(sys.argv[1]).read_text(encoding='utf-8'))
cap = min(int(data.get('max_rounds', 2)), int(sys.argv[2]))
orig = data.get('original_pr')
rounds = data.get('rounds')
if not isinstance(orig, int) or orig <= 0 or not isinstance(rounds, list):
    print('FAIL: invalid review ledger schema', file=sys.stderr)
    sys.exit(2)
counted = []
for r in rounds:
    if not isinstance(r, dict):
        print('FAIL: malformed round entry', file=sys.stderr)
        sys.exit(2)
    status = str(r.get('status', '')).upper()
    if status in ('TIMEOUT', 'INCOMPLETE', 'STALE_BASE') and r.get('claimed_clear'):
        print(f'FAIL: non-clear status {status} cannot be treated as CLEAR', file=sys.stderr)
        sys.exit(1)
    counted.append(r)
total = len(counted)
prs = sorted({r.get('pr') for r in counted})
if total > cap:
    print(f'FAIL: original PR #{orig} exceeded hard round cap ({total} > {cap}) across PRs {prs}. STOP looping and escalate to owner.', file=sys.stderr)
    sys.exit(1)
print(f'OK: original PR #{orig} within hard round cap ({total}/{cap}) across PRs {prs}.')
PY
