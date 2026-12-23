#!/usr/bin/env bash
# Mechanical Fail-Closed Gate: review-request-gate.sh (v4.5 Final, corrected)
# Every review pull request description must carry the exhaustive review request AND the exact
# verdict instruction, so reviewers are told that the only accepted passing verdict is the line
# "VERDICT: CLEAR" and that a failing verdict is "VERDICT: NOT CLEAR".
# Usage: review-request-gate.sh <pr-body-file>
#        gh pr view <n> --json body --jq .body | review-request-gate.sh -
set -euo pipefail

SRC="${1:?Usage: review-request-gate.sh <pr-body-file|->}"
if [[ "$SRC" == "-" ]]; then
  BODY_FILE="$(mktemp)"; trap 'rm -f "$BODY_FILE"' EXIT
  cat > "$BODY_FILE"
else
  BODY_FILE="$SRC"
fi
if [[ ! -f "$BODY_FILE" ]]; then
  echo "FAIL: PR body file not found: $BODY_FILE" >&2; exit 2
fi

python3 - "$BODY_FILE" <<'PY'
import re, sys
from pathlib import Path
body = Path(sys.argv[1]).read_text(encoding='utf-8', errors='replace').replace('\r\n', '\n')
# Strip Markdown quoting/emphasis so "> VERDICT: CLEAR" or "**VERDICT: CLEAR**" still count as the instruction text.
lines = [re.sub(r'^(?:\s*>)+\s*', '', ln).replace('**', '').replace(chr(96), '').strip() for ln in body.split('\n')]
problems = []
if 'EXHAUSTIVE SINGLE-PASS REVIEW REQUEST' not in body:
    problems.append('missing the "EXHAUSTIVE SINGLE-PASS REVIEW REQUEST" block')
if 'VERDICT: CLEAR' not in lines:
    problems.append('missing the exact verdict line "VERDICT: CLEAR"')
if 'VERDICT: NOT CLEAR' not in lines:
    problems.append('missing the exact failing verdict line "VERDICT: NOT CLEAR"')
flat = ' '.join(lines)
if not re.search(r'only accepted passing verdict is the exact line VERDICT: CLEAR', flat, re.I):
    problems.append('missing the instruction "The only accepted passing verdict is the exact line VERDICT: CLEAR"')
if problems:
    print('FAIL: review PR description does not instruct reviewers on the verdict contract: ' + '; '.join(problems), file=sys.stderr)
    print('Add references/exhaustive-review-prompt.md to the PR description.', file=sys.stderr)
    sys.exit(1)
print('OK: PR description carries the exhaustive review request and the exact VERDICT: CLEAR / VERDICT: NOT CLEAR instruction.')
PY
