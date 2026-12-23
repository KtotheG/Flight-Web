#!/usr/bin/env bash
# Scoped 1-command pause/wake/status for specific project runner units (v4.1).
# Requires explicit --units or RUNNER_UNITS (never globally stops unrelated runners or Ollama).
# Drains active jobs, never masks stop/start errors with || true, and verifies final systemctl is-active state.
set -euo pipefail

CMD="${1:-status}"
shift || true
UNITS_CSV="${RUNNER_UNITS:-}"
DRAIN_SEC="${DRAIN_SEC:-15}"

while (( $# > 0 )); do
  case "$1" in
    --units) UNITS_CSV="${2:?missing units list}"; shift 2 ;;
    --drain-sec) DRAIN_SEC="${2:?missing seconds}"; shift 2 ;;
    *) echo "Usage: $0 {pause|wake|status} --units unit1.service,unit2.service [--drain-sec 15]" >&2; exit 2 ;;
  esac
done

if [[ -z "$UNITS_CSV" ]]; then
  echo "FAIL: must specify project-scoped --units unit1.service,unit2.service (or RUNNER_UNITS). Global stop forbidden." >&2
  exit 2
fi

IFS="," read -r -a UNITS <<<"$UNITS_CSV"

case "$CMD" in
  pause|sleep)
    echo "Draining active jobs for up to ${DRAIN_SEC}s before stopping scoped units..."
    sleep "$DRAIN_SEC"
    for u in "${UNITS[@]}"; do
      sudo systemctl stop "$u"
      state="$(systemctl is-active "$u" || true)"
      if [[ "$state" == "active" || "$state" == "activating" ]]; then
        echo "FAIL: unit $u still $state after stop" >&2
        exit 1
      fi
      echo "STOPPED: $u ($state)"
    done
    ;;
  wake|start)
    for u in "${UNITS[@]}"; do
      sudo systemctl start "$u"
      state="$(systemctl is-active "$u")"
      if [[ "$state" != "active" ]]; then
        echo "FAIL: unit $u expected active, got $state" >&2
        exit 1
      fi
      echo "ACTIVE: $u"
    done
    ;;
  status)
    for u in "${UNITS[@]}"; do
      state="$(systemctl is-active "$u" || true)"
      echo "$u: $state"
    done
    ;;
  *)
    echo "Usage: $0 {pause|wake|status} --units unit1.service,unit2.service" >&2
    exit 2
    ;;
esac
