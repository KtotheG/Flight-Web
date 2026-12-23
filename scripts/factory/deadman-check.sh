#!/usr/bin/env bash
# Off-Host Dead-Man Switch: deadman-check.sh (v4.5 Final, corrected)
# Verifies controller heartbeat timestamp in state JSON is fresher than MAX_SILENCE_MINUTES.
# Corrected: a heartbeat in the future (beyond FUTURE_SKEW_SECONDS, default 120) is rejected; a future
# timestamp would otherwise look healthy forever.
set -euo pipefail

STATE_FILE="${1:?Usage: deadman-check.sh <controller-state.json> [max_silence_minutes]}"
MAX_SILENCE_MINUTES="${2:-15}"
FUTURE_SKEW_SECONDS="${FUTURE_SKEW_SECONDS:-120}"

if [[ ! -f "$STATE_FILE" ]]; then
  echo "ALERT: DEADMAN_MISSING_STATE state_file=$STATE_FILE" >&2
  exit 1
fi

python3 - "$STATE_FILE" "$MAX_SILENCE_MINUTES" "$FUTURE_SKEW_SECONDS" <<'PY'
import datetime, json, sys
from pathlib import Path
try:
    data = json.loads(Path(sys.argv[1]).read_text(encoding='utf-8'))
except (ValueError, OSError) as exc:
    print(f'ALERT: DEADMAN_UNREADABLE_STATE {exc}', file=sys.stderr)
    sys.exit(1)
max_min = float(sys.argv[2])
skew = float(sys.argv[3])
hb = data.get('last_heartbeat') if isinstance(data, dict) else None
if not hb:
    print('ALERT: DEADMAN_NO_HEARTBEAT', file=sys.stderr)
    sys.exit(1)
try:
    hb_dt = datetime.datetime.fromisoformat(str(hb).replace('Z', '+00:00'))
except ValueError:
    print(f'ALERT: DEADMAN_BAD_HEARTBEAT value={hb!r}', file=sys.stderr)
    sys.exit(1)
if hb_dt.tzinfo is None:
    hb_dt = hb_dt.replace(tzinfo=datetime.timezone.utc)
now = datetime.datetime.now(datetime.timezone.utc)
age_s = (now - hb_dt).total_seconds()
if age_s < -skew:
    print(f'ALERT: DEADMAN_FUTURE_HEARTBEAT heartbeat is {-age_s:.0f}s in the future (> {skew:.0f}s skew) (last={hb})', file=sys.stderr)
    sys.exit(1)
age_min = age_s / 60.0
if age_min > max_min:
    print(f'ALERT: DEADMAN_STALE heartbeat_age={age_min:.1f}m > max={max_min}m (last={hb})', file=sys.stderr)
    sys.exit(1)
print(f'OK: dead-man switch healthy (heartbeat_age={age_min:.1f}m <= {max_min}m).')
PY
