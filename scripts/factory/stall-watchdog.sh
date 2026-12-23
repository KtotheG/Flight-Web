#!/usr/bin/env bash
# Active Stall & Contention Watchdog: stall-watchdog.sh (v4.1)
# Defaults to --dry-run (observe-only) unless --enforce is explicitly passed.
# Excludes deploy/publish/release workflows from superseding cancellation.
# Measures active runtime from runStartedAt (NOT queued createdAt).
# Bounded retries on read-only API calls; exits with explicit BLOCKED status on API failure.
set -euo pipefail

REPO="${REPO:?Set REPO=owner/repo}"
MAX_AGE_MINUTES="${MAX_AGE_MINUTES:-45}"
ENFORCE=0
for arg in "$@"; do
  case "$arg" in
    --enforce) ENFORCE=1 ;;
    --dry-run) ENFORCE=0 ;;
    *) echo "Usage: $0 [--dry-run|--enforce]" >&2; exit 2 ;;
  esac
done

NOW_EPOCH="$(date -u +%s)"
echo "=== Active Stall Watchdog ($REPO | enforce=$ENFORCE) @ $(date -u +%Y-%m-%dT%H:%M:%SZ) ==="

gh_retry() {
  local attempt=1 max=3 out
  while (( attempt <= max )); do
    if out="$(gh api "$@" 2>/dev/null)"; then
      printf "%s" "$out"
      return 0
    fi
    sleep 2
    attempt=$((attempt + 1))
  done
  return 1
}

if ! RUNNERS_JSON="$(gh_retry "repos/$REPO/actions/runners")"; then
  echo "STATUS=BLOCKED reason=runners_api_unavailable" >&2
  exit 3
fi
if ! RUNS_JSON="$(gh_retry "repos/$REPO/actions/runs?per_page=50")"; then
  echo "STATUS=BLOCKED reason=runs_api_unavailable" >&2
  exit 3
fi

TO_CANCEL="$(python3 - "$RUNNERS_JSON" "$RUNS_JSON" "$NOW_EPOCH" "$MAX_AGE_MINUTES" <<'PY'
import datetime, json, re, sys
runners = json.loads(sys.argv[1]).get("runners", [])
runs = [r for r in json.loads(sys.argv[2]).get("workflow_runs", []) if r.get("status") in ("queued", "in_progress")]
now = int(sys.argv[3])
max_age_s = int(sys.argv[4]) * 60
online = [r for r in runners if r.get("status") == "online"]
idle = [r["name"] for r in online if not r.get("busy")]
busy = [r["name"] for r in online if r.get("busy")]
print(f"RUNNERS: online={len(online)} idle={idle} busy={busy}", file=sys.stderr)
PROTECTED_WF = re.compile(r"(deploy|publish|release|promote|migrate)", re.I)
by_key = {}
cancel = {}
for r in runs:
    name = r.get("name", "")
    if PROTECTED_WF.search(name):
        continue
    started = r.get("run_started_at")
    if r.get("status") == "in_progress" and started:
        start_ts = int(datetime.datetime.fromisoformat(started.replace("Z", "+00:00")).timestamp())
        active_age = now - start_ts
        if active_age > max_age_s:
            cancel[r["id"]] = f"active runtime {active_age // 60}m > {max_age_s // 60}m: {name}"
    created_ts = int(datetime.datetime.fromisoformat(r["created_at"].replace("Z", "+00:00")).timestamp())
    key = (r["workflow_id"], r["head_branch"])
    by_key.setdefault(key, []).append((created_ts, r["id"], name))
for key, items in by_key.items():
    if len(items) > 1:
        items.sort(reverse=True)
        for _, rid, name in items[1:]:
            cancel.setdefault(rid, f"superseded discardable CI on {key[1]}: {name}")
for rid, reason in sorted(cancel.items()):
    print(f"{rid}\t{reason}")
PY
)"

if [[ -z "$TO_CANCEL" ]]; then
  echo "STATUS=NO_WORK zero stalled or superseded discardable runs."
  exit 0
fi

while IFS=$'\t' read -r rid reason; do
  [[ -z "$rid" ]] && continue
  if (( ENFORCE == 0 )); then
    echo "[DRY-RUN] would cancel run $rid ($reason)"
  else
    echo "CANCELLING run $rid ($reason)"
    gh api -X POST "repos/$REPO/actions/runs/$rid/cancel" >/dev/null
  fi
done <<<"$TO_CANCEL"
