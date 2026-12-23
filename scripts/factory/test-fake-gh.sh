#!/usr/bin/env bash
# Fake gh for offline controller tests. Per-PR state lives in $FAKEGH_DIR/pr<N>/.
# Paginated endpoints are returned in --slurp form (array of pages).
echo "$*" >> "$FAKEGH_DIR/gh.log"
D="$FAKEGH_DIR"
slurp_list() { if [[ " $* " == *" --slurp "* ]] || [[ "${SLURP:-0}" == 1 ]]; then if [[ -f "$1" ]]; then printf '['; cat "$1"; printf ']'; else echo '[[]]'; fi; else if [[ -f "$1" ]]; then cat "$1"; else echo '[]'; fi; fi; }
slurp_obj() { if [[ -f "$1" ]]; then printf '['; cat "$1"; printf ']'; else echo '[{"check_runs": []}]'; fi; }
case "$1 $2" in
  "issue list") cat "$D/issues.json" 2>/dev/null || echo '[]' ;;
  "pr list") cat "$D/prs.json" 2>/dev/null || echo '[]' ;;
  "pr view") n="$3"; if [[ -f "$D/prview.json" ]]; then cat "$D/prview.json"; elif [[ -f "$D/pr$n/prview.json" ]]; then cat "$D/pr$n/prview.json"; fi ;;
  "workflow run") echo dispatched >> "$D/dispatch.log" ;;
  "pr merge")
    MH=""; prev=""
    for a in "$@"; do [[ "$prev" == "--match-head-commit" ]] && MH="$a"; prev="$a"; done
    HEAD="$(python3 -c "import json; print(json.load(open('$D/prview.json'))['headRefOid'])")"
    [[ -n "$MH" && "$MH" == "$HEAD" ]] || { echo "head mismatch" >&2; exit 1; }
    if [[ -d "$D/remote/repo.git" ]]; then git -C "$D/remote/repo.git" update-ref refs/heads/main "$(git -C "$D/remote/repo.git" rev-parse refs/heads/cand)"; fi
    echo merged >> "$D/merge.log" ;;
  api*)
    url=""; for a in "$@"; do case "$a" in repos/*) url="$a";; esac; done
    case "$url" in
      *check-runs*) sha="$(sed -E 's#.*/commits/([0-9a-f]+)/check-runs.*#\1#' <<<"$url")"; if [[ -f "$D/checks_$sha.json" ]]; then slurp_obj "$D/checks_$sha.json"; else slurp_obj "$D/checks.json"; fi ;;
      */pulls/*/reviews*) n="$(sed -E 's#.*/pulls/([0-9]+)/reviews.*#\1#' <<<"$url")"; if [[ -f "$D/reviews.json" && ! -f "$D/pr$n/reviews.json" ]]; then slurp_list "$D/reviews.json" "$@"; else slurp_list "$D/pr$n/reviews.json" "$@"; fi ;;
      */pulls/*) n="$(sed -E 's#.*/pulls/([0-9]+).*#\1#' <<<"$url")"; cat "$D/pr$n/pull.json" ;;
      */actions/workflows/*/runs*) slurp_obj "$D/wfruns.json" ;;
      */actions/runs/*) id="${url##*/}"; if [[ -f "$D/run_$id.json" ]]; then cat "$D/run_$id.json"; else echo '{}'; fi ;;
      *) echo "unexpected api $url" >&2; exit 1 ;;
    esac ;;
  *) echo "unexpected gh $*" >&2; exit 1 ;;
esac
