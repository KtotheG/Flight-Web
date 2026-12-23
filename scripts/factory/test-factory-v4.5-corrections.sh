#!/usr/bin/env bash
# Factory v4.5 Final corrections: regression suite for every corrected gate defect.
# Offline: uses real git repos in /tmp and scripts/test-fake-gh.sh for GitHub evidence.
set -uo pipefail

SCRIPTS_DIR="$(cd "$(dirname "$0")" && pwd)"
BUNDLE="$(cd "$SCRIPTS_DIR/.." && pwd)"
if [[ ! -d "$BUNDLE/references" && -d "$SCRIPTS_DIR/references" ]]; then BUNDLE="$SCRIPTS_DIR"; fi  # installed layout: references/ beside the scripts
SCRATCH="$(mktemp -d)"
trap 'rm -rf "$SCRATCH"' EXIT
PASS=0; FAILN=0; N=0
ok()  { N=$((N+1)); if [[ "$1" == 0 ]]; then PASS=$((PASS+1)); r=PASS; else FAILN=$((FAILN+1)); r=FAIL; fi; printf "| %2s | %-70s | %s | %s |\n" "$N" "$2" "$r" "$3"; }

new_repo() {
  local R="$1"
  mkdir -p "$R/src" "$R/tests" "$R/toolbox" "$R/playbooks" "$R/scripts" "$R/.github/workflows"
  git -C "$R" init -q -b main
  git -C "$R" config user.email t@example.invalid; git -C "$R" config user.name tester
  printf 'def add(a, b):\n    return a + b\n' > "$R/src/app.py"
  printf 'def test_add():\n    assert 1 + 1 == 2\n\ndef test_sub():\n    assert 2 - 1 == 1\n' > "$R/tests/test_app.py"
  printf '#!/usr/bin/env bash\necho OK\n' > "$R/toolbox/run-unit-tests.sh"
  printf 'print("controller")\n' > "$R/scripts/control.py"
  chmod +x "$R/toolbox/run-unit-tests.sh"
  printf '# Playbook\n## DONE MEANS\n- [ ] tests pass\n' > "$R/playbooks/core.md"
  printf 'name: ci\non: [pull_request]\n' > "$R/.github/workflows/ci.yml"
  git -C "$R" add -A; git -C "$R" commit -q -m baseline
}
pg() { local R="$1"; shift; (cd "$R" && env -u CONTROLLER_VERIFIED_OWNER_APPROVAL bash "$SCRIPTS_DIR/pr-playbook-gate.sh" "$@" >/dev/null 2>&1); echo $?; }
commit_all() { git -C "$1" add -A; if [[ -n "${3:-}" ]]; then git -C "$1" commit -q -m "$2" -m "$3"; else git -C "$1" commit -q -m "$2"; fi; }

echo "| #  | Regression case                                                        | Result | Detail |"
echo "|---:|------------------------------------------------------------------------|--------|--------|"

# ---------- 1. review verdicts ----------
rv() { env FACTORY_TEST_FIXTURE=1 bash "$SCRIPTS_DIR/review-verdict-gate.sh" --pr 5 --head "$1" --reviewers "$2" --reviews-json "$3" >/dev/null 2>&1; echo $?; }
H=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
mk() { printf '%s\n' "$2" > "$SCRATCH/$1.json"; }
mk clear1 "[{\"id\":1,\"user\":{\"login\":\"rev-bot\"},\"state\":\"COMMENTED\",\"commit_id\":\"$H\",\"submitted_at\":\"2026-12-01T00:00:01Z\",\"body\":\"VERDICT: CLEAR\"}]"
mk unclear "[{\"id\":1,\"user\":{\"login\":\"rev-bot\"},\"state\":\"COMMENTED\",\"commit_id\":\"$H\",\"submitted_at\":\"2026-12-01T00:00:01Z\",\"body\":\"VERDICT: UNCLEAR\"}]"
mk bare "[{\"id\":1,\"user\":{\"login\":\"rev-bot\"},\"state\":\"COMMENTED\",\"commit_id\":\"$H\",\"submitted_at\":\"2026-12-01T00:00:01Z\",\"body\":\"CLEAR\"}]"
mk stranger "[{\"id\":1,\"user\":{\"login\":\"someone-else\"},\"state\":\"APPROVED\",\"commit_id\":\"$H\",\"submitted_at\":\"2026-12-01T00:00:01Z\",\"body\":\"VERDICT: CLEAR\"}]"
mk later "[{\"id\":1,\"user\":{\"login\":\"rev-bot\"},\"state\":\"COMMENTED\",\"commit_id\":\"$H\",\"submitted_at\":\"2026-12-01T00:00:01Z\",\"body\":\"VERDICT: CLEAR\"},{\"id\":2,\"user\":{\"login\":\"rev-bot\"},\"state\":\"CHANGES_REQUESTED\",\"commit_id\":\"$H\",\"submitted_at\":\"2026-12-01T00:00:02Z\",\"body\":\"bug found\"}]"
mk stale "[{\"id\":1,\"user\":{\"login\":\"rev-bot\"},\"state\":\"COMMENTED\",\"commit_id\":\"bbbb\",\"submitted_at\":\"2026-12-01T00:00:01Z\",\"body\":\"VERDICT: CLEAR\"}]"
[[ "$(rv $H rev-bot "$SCRATCH/clear1.json")" == 0 ]] && c=0 || c=1; ok $c "structured VERDICT: CLEAR by allowlisted reviewer on exact head passes" ""
[[ "$(rv $H rev-bot "$SCRATCH/unclear.json")" != 0 ]] && c=0 || c=1; ok $c "VERDICT: UNCLEAR does not count as CLEAR" ""
[[ "$(rv $H rev-bot "$SCRATCH/bare.json")" != 0 ]] && c=0 || c=1; ok $c "bare CLEAR text does not count as CLEAR" ""
[[ "$(rv $H rev-bot "$SCRATCH/stranger.json")" != 0 ]] && c=0 || c=1; ok $c "CLEAR from a non-allowlisted login does not count" ""
[[ "$(rv $H rev-bot "$SCRATCH/later.json")" != 0 ]] && c=0 || c=1; ok $c "later non-CLEAR review on same SHA cancels earlier CLEAR" ""
[[ "$(rv $H rev-bot "$SCRATCH/stale.json")" != 0 ]] && c=0 || c=1; ok $c "CLEAR on a different SHA does not count" ""
FACTORY_TEST_FIXTURE=1 bash "$SCRIPTS_DIR/review-verdict-gate.sh" --pr 5 --head $H --reviews-json "$SCRATCH/clear1.json" >/dev/null 2>&1; [[ $? != 0 ]] && c=0 || c=1; ok $c "missing reviewer allowlist fails closed" ""
bash "$SCRIPTS_DIR/review-verdict-gate.sh" --pr 5 --head $H --reviewers rev-bot --reviews-json "$SCRATCH/clear1.json" >/dev/null 2>&1; [[ $? != 0 ]] && c=0 || c=1; ok $c "fixture reviews refused outside FACTORY_TEST_FIXTURE=1" ""
printf '{"authenticated": true, "verdict": "CLEAR", "head_sha": "%s"}\n' "$H" > "$SCRATCH/hand.json"
bash "$SCRIPTS_DIR/review-verdict-gate.sh" "$SCRATCH/hand.json" o/r 5 $H >/dev/null 2>&1; [[ $? != 0 ]] && c=0 || c=1; ok $c "handwritten authenticated:true verdict file rejected" ""

# ---------- 5. protected files / weakened tests / exemption scope ----------
R="$SCRATCH/g"; new_repo "$R"
git -C "$R" checkout -q -b m1 main; printf 'print("changed")\n' > "$R/scripts/control.py"; commit_all "$R" mod-control
[[ "$(pg "$R" main HEAD)" != 0 ]] && c=0 || c=1; ok $c "modify scripts/control.py rejected" ""
printf -- '- [ ] controller change reviewed and covered by DONE MEANS\n' >> "$R/playbooks/core.md"; commit_all "$R" playbook-note; printf 'def test_ctrl():\n    assert True\n' > "$R/tests/test_ctrl.py"; commit_all "$R" ctrl-test
(cd "$R" && CONTROLLER_VERIFIED_OWNER_APPROVAL=1 bash "$SCRIPTS_DIR/pr-playbook-gate.sh" main HEAD >/dev/null 2>&1); [[ $? == 0 ]] && c=0 || c=1; ok $c "controller-verified owner approval allows scripts/control.py change" ""
git -C "$R" checkout -q -b m2 main; git -C "$R" rm -q scripts/control.py; commit_all "$R" del-control
[[ "$(pg "$R" main HEAD)" != 0 ]] && c=0 || c=1; ok $c "delete scripts/control.py rejected" ""
git -C "$R" checkout -q -b m3 main; printf 'name: new\non: [push]\n' > "$R/.github/workflows/new.yml"; commit_all "$R" add-workflow
[[ "$(pg "$R" main HEAD)" != 0 ]] && c=0 || c=1; ok $c "new workflow file rejected" ""
git -C "$R" checkout -q -b m4 main; git -C "$R" mv toolbox/run-unit-tests.sh toolbox/run-unit-tests-old.sh; commit_all "$R" rename-gate
[[ "$(pg "$R" main HEAD)" != 0 ]] && c=0 || c=1; ok $c "renamed toolbox gate rejected" ""
git -C "$R" checkout -q -b m5 main; printf 'import pytest\n\ndef test_add():\n    pytest.skip("later")\n    assert 1 + 1 == 2\n\ndef test_sub():\n    assert 2 - 1 == 1\n' > "$R/tests/test_app.py"; printf -- '- [ ] skip note added for regression coverage\n' >> "$R/playbooks/core.md"; commit_all "$R" skip-test
[[ "$(pg "$R" main HEAD)" != 0 ]] && c=0 || c=1; ok $c "skipping an existing test rejected" ""
git -C "$R" checkout -q -b m6 main; printf 'def test_add():\n    pass\n\ndef test_sub():\n    assert 2 - 1 == 1\n\ndef test_extra():\n    assert True\n    assert 1\n' > "$R/tests/test_app.py"; printf -- '- [ ] assertion note added for regression coverage\n' >> "$R/playbooks/core.md"; commit_all "$R" weaken
[[ "$(pg "$R" main HEAD)" != 0 ]] && c=0 || c=1; ok $c "removed assertion with extra trivial asserts rejected" ""
git -C "$R" checkout -q -b m7 main; git -C "$R" mv tests/test_app.py tests/app_disabled.py.txt; printf -- '- [ ] rename note added for regression coverage\n' >> "$R/playbooks/core.md"; commit_all "$R" rename-test
[[ "$(pg "$R" main HEAD)" != 0 ]] && c=0 || c=1; ok $c "renaming a test to a non-test name rejected" ""
git -C "$R" checkout -q -b m8 main; printf 'def other():\n    return 1\n' > "$R/src/other.py"; printf '# change\n' >> "$R/src/app.py"; commit_all "$R" two-files "PLAYBOOK-EXEMPT: reason=docs only; scope=src/app.py; expires=2027-01-02"
[[ "$(pg "$R" main HEAD)" != 0 ]] && c=0 || c=1; ok $c "PLAYBOOK-EXEMPT scope not covering every changed code file rejected" ""
git -C "$R" checkout -q -b m9 main; printf '# change\n' >> "$R/src/app.py"; commit_all "$R" one-file "PLAYBOOK-EXEMPT: reason=hotfix; scope=src/app.py; expires=2027-01-02"
[[ "$(pg "$R" main HEAD)" == 0 ]] && c=0 || c=1; ok $c "PLAYBOOK-EXEMPT scope covering every changed code file accepted" ""
git -C "$R" checkout -q -b m10 main; printf 'def add(a, b):\n    return a + b\n\ndef mul(a, b):\n    return a * b\n' > "$R/src/app.py"; printf 'def test_mul():\n    assert 2 * 3 == 6\n' > "$R/tests/test_mul.py"; printf -- '- [ ] mul regression covered by test_mul\n' >> "$R/playbooks/core.md"; commit_all "$R" good
[[ "$(pg "$R" main HEAD)" == 0 ]] && c=0 || c=1; ok $c "normal good change with new test and playbook line accepted" ""

# ---------- 6. regression proof import error; deadman future ----------
P="$SCRATCH/rp"; mkdir -p "$P/src" "$P/tests"; git -C "$P" init -q -b main; git -C "$P" config user.email t@e; git -C "$P" config user.name t
printf 'def calc(x):\n    return x\n' > "$P/src/calc.py"; git -C "$P" add -A; git -C "$P" commit -q -m base
git -C "$P" checkout -q -b imp main
printf 'import sys\nsys.path.insert(0, "src")\nimport module_that_does_not_exist_yet\n' > "$P/tests/test_imp.py"
printf '\ndef missing_feature(x):\n    return x * 2\n' >> "$P/src/calc.py"
git -C "$P" add -A; git -C "$P" commit -q -m attr-only-red
(cd "$P" && bash "$SCRIPTS_DIR/regression-proof-gate.sh" main imp tests/test_imp.py "python3 tests/test_imp.py" >/dev/null 2>&1); [[ $? != 0 ]] && c=0 || c=1; ok $c "regression-proof rejects red that is only a missing-module import error" ""
git -C "$P" checkout -q -b imp2 main; mkdir -p "$P/tests"
printf 'import sys\nsys.path.insert(0, "src")\nfrom calc import not_there_yet\nassert not_there_yet(2) == 4\n' > "$P/tests/test_imp2.py"
printf '\ndef not_there_yet(x):\n    return x * 2\n' >> "$P/src/calc.py"
git -C "$P" add -A; git -C "$P" commit -q -m importerror-red
(cd "$P" && bash "$SCRIPTS_DIR/regression-proof-gate.sh" main imp2 tests/test_imp2.py "python3 tests/test_imp2.py" >/dev/null 2>&1); [[ $? != 0 ]] && c=0 || c=1; ok $c "regression-proof rejects red that is only an ImportError" ""
git -C "$P" checkout -q -b real main; mkdir -p "$P/tests"
printf 'def calc(x):\n    return x * 2\n' > "$P/src/calc.py"
printf 'import sys\nsys.path.insert(0, "src")\nfrom calc import calc\nassert calc(3) == 6\n' > "$P/tests/test_real.py"
git -C "$P" add -A; git -C "$P" commit -q -m real
(cd "$P" && bash "$SCRIPTS_DIR/regression-proof-gate.sh" main real tests/test_real.py "python3 tests/test_real.py" >/dev/null 2>&1); [[ $? == 0 ]] && c=0 || c=1; ok $c "regression-proof accepts genuine assertion red then green" ""
printf '{"last_heartbeat": "2099-01-01T00:00:00Z"}\n' > "$SCRATCH/future.json"
bash "$SCRIPTS_DIR/deadman-check.sh" "$SCRATCH/future.json" 15 >/dev/null 2>&1; [[ $? != 0 ]] && c=0 || c=1; ok $c "deadman-check rejects future heartbeat (2099)" ""
printf '{"last_heartbeat": "%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$SCRATCH/now.json"
bash "$SCRIPTS_DIR/deadman-check.sh" "$SCRATCH/now.json" 15 >/dev/null 2>&1; [[ $? == 0 ]] && c=0 || c=1; ok $c "deadman-check accepts current heartbeat" ""

# ---------- controller: proof, merge ----------
GH="$SCRATCH/gh"; mkdir -p "$GH/bin"; cp "$SCRIPTS_DIR/test-fake-gh.sh" "$GH/bin/gh"; chmod +x "$GH/bin/gh"
C="$SCRATCH/ctl"; new_repo "$C"
ST="$SCRATCH/state.json"; STOP="$SCRATCH/STOP"
CTL=(python3 "$SCRIPTS_DIR/control.py" --repo "$C" --state "$ST" --stop-file "$STOP")
"${CTL[@]}" init >/dev/null
for k in blocked clean_merge clean_merge clean_merge; do "${CTL[@]}" record-proof "$k" >/dev/null 2>&1; done
PR="$(python3 -c "import json; d=json.load(open('$ST')); print(d['proof']['blocked'], d['proof']['clean_merges'], d['automerge_enabled'])")"
[[ "$PR" == "0 0 False" ]] && c=0 || c=1; ok $c "manual record-proof cannot unlock earned automerge" "$PR"

CHECK='Lenses 1-5: Trusted Base Gates, Required Tests & Bound CI Receipt'
evidence() { # pr branch verdict
  local n="$1" br="$2" v="${3:-CLEAR}" h; h="$(git -C "$C" rev-parse "$br")"; mkdir -p "$GH/pr$n"
  printf '{"headRefOid":"%s","baseRefName":"main","number":%s,"title":"%s","body":"# Exhaustive Single-Pass External Review Request\\n\\nPaste this block into every external review PR description (and every manual handoff to ChatGPT / Claude):\\n\\n```\\nEXHAUSTIVE SINGLE-PASS REVIEW REQUEST\\n\\nPerform ONE complete, exhaustive review of EVERY changed file in this diff.\\nReport ALL bugs, security vulnerabilities, error-path gaps, edge cases, state/cache leaks,\\nUX/layout/control-scoping defects, and test mismatches in ONE severity-ranked list:\\n\\nFor each finding include: Severity (Blocker / High / Medium / Low), File & Line, Root Cause, and Concrete Fix.\\n\\nIMPORTANT:\\n- Do NOT stop after the first 2-3 findings.\\n- Do NOT drip-feed issues across multiple rounds.\\n- Submit your verdict as a GitHub review on the exact head SHA of this pull request.\\n- End that review with exactly one verdict line, on its own line, in this exact form:\\n  VERDICT: CLEAR\\n  or\\n  VERDICT: NOT CLEAR\\n- Use VERDICT: CLEAR only when the diff is clean with zero real defects.\\n- Use VERDICT: NOT CLEAR when any real defect remains.\\n- The only accepted passing verdict is the exact line VERDICT: CLEAR. A bare CLEAR, UNCLEAR, CLEARLY, or any other wording is not accepted.\\n```\\n"}\n' "$h" "$n" "$br" > "$GH/pr$n/prview.json"
  printf '{"check_runs":[{"name":"%s","status":"completed","conclusion":"success","head_sha":"%s"}]}\n' "$CHECK" "$h" > "$GH/checks_$h.json"
  printf '[{"id":%s,"user":{"login":"rev-bot"},"state":"COMMENTED","commit_id":"%s","submitted_at":"2026-12-01T00:00:00Z","body":"VERDICT: %s"}]\n' "$n" "$h" "$v" > "$GH/pr$n/reviews.json"
}
git -C "$C" checkout -q -b cand1 main; printf 'def add(a, b):\n    return a + b  # c1\n' > "$C/src/app.py"; printf 'def test_c1():\n    assert True\n' > "$C/tests/test_c1.py"; printf -- '- [ ] c1 regression covered by test_c1\n' >> "$C/playbooks/core.md"; commit_all "$C" c1
git -C "$C" checkout -q main
evidence 1 cand1 UNCLEAR
mkdir -p "$C/receipts"; printf '{"status":"PASS"}\n' > "$C/receipts/ci.json"; printf '{"verdict":"CLEAR"}\n' > "$C/receipts/rv.json"
BASE0="$(git -C "$C" rev-parse main)"
FAKEGH_DIR="$GH" PATH="$GH/bin:$PATH" "${CTL[@]}" merge --candidate-branch cand1 --github-repo o/r --pr 1 --reviewers rev-bot --ci-receipt "$C/receipts/ci.json" --review-receipt "$C/receipts/rv.json" >/dev/null 2>&1; rc=$?
[[ $rc != 0 && "$(git -C "$C" rev-parse main)" == "$BASE0" ]] && c=0 || c=1; ok $c "local merge refuses UNCLEAR review even with PASS/CLEAR receipts" "rc=$rc"
evidence 1 cand1 CLEAR
printf 'modified receipt\n' > "$C/receipts/ci.json"
OUT="$(FAKEGH_DIR="$GH" PATH="$GH/bin:$PATH" "${CTL[@]}" merge --candidate-branch cand1 --ci-receipt "$C/receipts/ci.json" --review-receipt "$C/receipts/rv.json" 2>&1)"; rc=$?
[[ $rc != 0 && "$OUT" != *Traceback* && "$(git -C "$C" rev-parse main)" == "$BASE0" ]] && c=0 || c=1; ok $c "local merge without GitHub evidence refuses modified receipts, no crash" "rc=$rc"
git -C "$C" checkout -q -- . 2>/dev/null; rm -rf "$C/receipts"
OUT="$(FAKEGH_DIR="$GH" PATH="$GH/bin:$PATH" "${CTL[@]}" merge --candidate-branch cand1 --github-repo o/r --pr 1 --reviewers rev-bot 2>&1)"; rc=$?
[[ $rc == 0 && "$(git -C "$C" rev-parse main)" != "$BASE0" ]] && c=0 || c=1; ok $c "local merge succeeds on GitHub-verified CI + structured CLEAR" "rc=$rc"
CM="$(python3 -c "import json; print(json.load(open('$ST'))['proof']['clean_merges'])")"
[[ "$CM" == 1 ]] && c=0 || c=1; ok $c "verified merge records controller-verified clean_merge proof" "clean_merges=$CM"

# ---------- tick dispatch ----------
git clone -q "$C" "$SCRATCH/tickclone"
TC="$SCRATCH/tickclone"; git -C "$TC" checkout -q main
TST="$SCRATCH/tickstate.json"
TCTL=(python3 "$SCRIPTS_DIR/control.py" --repo "$TC" --state "$TST" --stop-file "$STOP")
"${TCTL[@]}" init >/dev/null
TG="$SCRATCH/tgh"; mkdir -p "$TG/bin"; cp "$SCRIPTS_DIR/test-fake-gh.sh" "$TG/bin/gh"; chmod +x "$TG/bin/gh"
echo '[{"number": 1, "title": "bug one"}]' > "$TG/issues.json"
echo '[{"number": 50, "headRefName": "x", "headRefOid": "0000", "body": "Fixes #10", "title": "ten"}]' > "$TG/prs.json"
FAKEGH_DIR="$TG" PATH="$TG/bin:$PATH" "${TCTL[@]}" tick --github-repo o/r --reviewers rev-bot --dry-run >/dev/null 2>&1
A1="$(python3 -c "import json; d=json.load(open('$TST')); print(d['assignments'].get('issue-1', {}).get('local_attempts', 0))")"
[[ ! -f "$TG/dispatch.log" && "$A1" == 0 ]] && c=0 || c=1; ok $c "dry-run never dispatches or debits attempts; PR 'Fixes #10' does not link issue #1" "attempts=$A1"
echo '{"workflow_runs": [{"id": 777, "status": "in_progress", "created_at": "2099-01-01T00:00:00Z"}]}' > "$TG/wfruns.json"
echo '{"id": 777, "status": "in_progress"}' > "$TG/run_777.json"
for i in 1 2 3; do FAKEGH_DIR="$TG" PATH="$TG/bin:$PATH" "${TCTL[@]}" tick --github-repo o/r --reviewers rev-bot >/dev/null 2>&1; done
DN="$(wc -l < "$TG/dispatch.log" 2>/dev/null || echo 0)"
RID="$(python3 -c "import json; d=json.load(open('$TST')); a=d['assignments'].get('issue-1', {}); print(a.get('local_attempts'), a.get('dispatched_run_id'))")"
[[ "$DN" == 1 && "$RID" == "1 777" ]] && c=0 || c=1; ok $c "dispatch records run id; no redispatch while that run is in progress" "dispatches=$DN attempts,run=$RID"
echo '{"id": 777, "status": "completed", "conclusion": "failure"}' > "$TG/run_777.json"
FAKEGH_DIR="$TG" PATH="$TG/bin:$PATH" "${TCTL[@]}" tick --github-repo o/r --reviewers rev-bot >/dev/null 2>&1
DN2="$(wc -l < "$TG/dispatch.log" 2>/dev/null || echo 0)"
[[ "$DN2" == 2 ]] && c=0 || c=1; ok $c "after the dispatched run completes, a retry within budget is allowed" "dispatches=$DN2"
FAKEGH_DIR="$TG" PATH="$TG/bin:$PATH" "${TCTL[@]}" tick --github-repo o/r --reviewers rev-bot --paid-escalation >/dev/null 2>&1; rc=$?
[[ $rc != 0 ]] && c=0 || c=1; ok $c "tick --paid-escalation refused while paid_escalation=false" "rc=$rc"
FAKEGH_DIR="$TG" PATH="$TG/bin:$PATH" "${TCTL[@]}" tick --github-repo o/r >/dev/null 2>&1; rc=$?
[[ $rc != 0 ]] && c=0 || c=1; ok $c "tick without reviewer allowlist fails closed" "rc=$rc"
grep -q "DEFAULT_REQUIRED_CHECK = 'Lenses 1-5: Trusted Base Gates, Required Tests & Bound CI Receipt'" "$SCRIPTS_DIR/control.py" && grep -q "name: 'Lenses 1-5: Trusted Base Gates, Required Tests & Bound CI Receipt'" "$BUNDLE/references/candidate-ci.yml" && c=0 || c=1; ok $c "default required check equals candidate-ci job name" ""
grep -q 'run_round_cap' "$SCRIPTS_DIR/control.py" && grep -q "REVIEW ONLY" "$SCRIPTS_DIR/control.py" && c=0 || c=1; ok $c "tick enforces round-cap-gate and skips REVIEW ONLY mirrors" ""

# ---------- 7/8/9 workflows and templates ----------
SKILLF="$BUNDLE/SKILL.md"; [[ -f "$SKILLF" ]] || SKILLF="$BUNDLE/references/FACTORY-SKILL.md"
W1="$BUNDLE/references/factory-worker.yml"; W2="$BUNDLE/references/candidate-ci.yml"
! grep -Eq '^[[:space:]]*git clean' "$W1" && grep -q 'git add -A' "$W1" && c=0 || c=1; ok $c "factory-worker keeps new untracked files (no git clean)" ""
grep -q 'candidate.bundle' "$W1" && grep -q 'worker-candidate-' "$W1" && c=0 || c=1; ok $c "factory-worker uploads validated commit bundle for controller" ""
! grep -Eq 'uses: actions/[a-z-]+@v[0-9]' "$W1" "$W2" && grep -Eq 'actions/checkout@[0-9a-f]{40}' "$W1" && grep -Eq 'actions/checkout@[0-9a-f]{40}' "$W2" && c=0 || c=1; ok $c "Actions pinned by full commit SHA in both workflows" ""
grep -q "flight-local" "$W2" && grep -q "flight-ai" "$W2" && grep -q "qwen2.5-coder:7b" "$W2" && grep -q "FACTORY_CI_LABEL" "$W2" && c=0 || c=1; ok $c "candidate-ci maps MSI labels flight-local/flight-ai and qwen2.5-coder:7b" ""
PC="$(grep -c 'persist-credentials: false' "$W2")"; CO="$(grep -c 'uses: actions/checkout@' "$W2")"
[[ "$PC" == "$CO" ]] && c=0 || c=1; ok $c "candidate-ci sets persist-credentials: false on every checkout" "$PC/$CO"
grep -q 'pull_request.head.sha' "$W2" && c=0 || c=1; ok $c "candidate-ci binds receipt to PR head SHA" ""
grep -q 'Factory Pin:\*\* v4.5' "$BUNDLE/references/playbook-template.md" && c=0 || c=1; ok $c "playbook template pins Factory v4.5" ""
[[ -f "$BUNDLE/references/FACTORY.md" ]] && grep -q 'Paid-minute budget' "$BUNDLE/references/FACTORY.md" && c=0 || c=1; ok $c "FACTORY.md template exists with paid-minute budget" ""
grep -q '6 GB VRAM' "$SKILLF" && grep -q 'Paid-minute budget measurement' "$SKILLF" && c=0 || c=1; ok $c "SKILL.md covers 6 GB tier and paid-minute measurement" ""

# worker untracked-file behavior, executed for real
WK="$SCRATCH/wk"; mkdir -p "$WK/tests"; git -C "$WK" init -q -b main; git -C "$WK" config user.email t@e; git -C "$WK" config user.name t
echo base > "$WK/a.txt"; git -C "$WK" add -A; git -C "$WK" commit -q -m base
echo 'def test_new(): assert True' > "$WK/tests/test_new.py"; mkdir -p "$SCRATCH"; git -C "$WK" rev-parse HEAD > "$SCRATCH/base_sha.txt"; touch "$WK/.aider.chat.history.md"
STEP="$(python3 - "$W1" <<'PY'
import sys, yaml
d = yaml.safe_load(open(sys.argv[1]))
for st in d['jobs']['implement']['steps']:
    if st.get('name', '').startswith('Build and validate patch'):
        print(st['run'])
PY
)"
(cd "$WK" && ASSIGNMENT=a BASE_BRANCH=main RUNNER_TEMP="$SCRATCH" bash -c "$STEP" >/dev/null 2>&1)
grep -q 'tests/test_new.py' "$SCRATCH/worker_out/changed_files.txt" 2>/dev/null && [[ ! -e "$WK/.aider.chat.history.md" ]] && c=0 || c=1; ok $c "worker patch step includes new untracked test and drops aider droppings" "$(cat "$SCRATCH/worker_out/changed_files.txt" 2>/dev/null | tr '\n' ' ')"


# ---------- review request gate: PR description must instruct VERDICT: CLEAR / VERDICT: NOT CLEAR ----------
RRG="$SCRIPTS_DIR/review-request-gate.sh"
PROMPT_F="$BUNDLE/references/exhaustive-review-prompt.md"
RR="$SCRATCH/rr"; mkdir -p "$RR"
cp "$PROMPT_F" "$RR/full.md"
bash "$RRG" "$RR/full.md" >/dev/null 2>&1 && c=0 || c=1; ok $c "review-request-gate accepts the exhaustive review prompt" ""
bash "$RRG" - < "$PROMPT_F" >/dev/null 2>&1 && c=0 || c=1; ok $c "review-request-gate accepts the prompt on stdin" ""
printf 'Please review this PR.\n' > "$RR/plain.md"
bash "$RRG" "$RR/plain.md" >/dev/null 2>&1 && c=1 || c=0; ok $c "review-request-gate rejects a description without the review request" ""
: > "$RR/empty.md"
bash "$RRG" "$RR/empty.md" >/dev/null 2>&1 && c=1 || c=0; ok $c "review-request-gate rejects an empty description" ""
grep -v 'only accepted passing verdict is the exact line' "$PROMPT_F" > "$RR/nosentence.md"
bash "$RRG" "$RR/nosentence.md" >/dev/null 2>&1 && c=1 || c=0; ok $c "review-request-gate rejects request missing the 'only accepted passing verdict' instruction" ""
sed 's/^  VERDICT: NOT CLEAR$/  NOT CLEAR/' "$PROMPT_F" > "$RR/nonotclear.md"
bash "$RRG" "$RR/nonotclear.md" >/dev/null 2>&1 && c=1 || c=0; ok $c "review-request-gate rejects request missing the exact 'VERDICT: NOT CLEAR' line" ""
sed 's/^  VERDICT: CLEAR$/  CLEAR/' "$PROMPT_F" > "$RR/bareclear.md"
bash "$RRG" "$RR/bareclear.md" >/dev/null 2>&1 && c=1 || c=0; ok $c "review-request-gate rejects request that tells reviewers to write a bare CLEAR" ""
grep -q 'only accepted passing verdict is the exact line VERDICT: CLEAR' "$PROMPT_F" && grep -qx '  VERDICT: NOT CLEAR' "$PROMPT_F" && c=0 || c=1; ok $c "bundled exhaustive review prompt carries the exact verdict instruction" ""
grep -q 'only accepted passing verdict is the exact line' "$SKILLF" && c=0 || c=1; ok $c "factory skill states the only accepted passing verdict is the exact line VERDICT: CLEAR" ""

# controller: a PR whose description lacks the verdict instruction is never merged, even with green CI + structured CLEAR
git -C "$C" checkout -q -b cand_rr main; printf 'def add(a, b):\n    return a + b  # rr\n' > "$C/src/app.py"; printf 'def test_rr():\n    assert True\n' > "$C/tests/test_rr.py"; printf -- '- [ ] rr regression covered by test_rr\n' >> "$C/playbooks/core.md"; commit_all "$C" rr
git -C "$C" checkout -q main
evidence 1 cand_rr CLEAR
python3 - "$GH/pr1/prview.json" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p)); d['body'] = 'Fixes the bug. Reviewers: reply CLEAR if fine.'; json.dump(d, open(p, 'w'))
PY
BASE_RR="$(git -C "$C" rev-parse main)"
OUT="$(FAKEGH_DIR="$GH" PATH="$GH/bin:$PATH" "${CTL[@]}" merge --candidate-branch cand_rr --github-repo o/r --pr 1 --reviewers rev-bot 2>&1)"; rc=$?
RRSTATE="$(python3 -c "import json; d=json.load(open('$ST')); print(any(e.get('review_request_ok') is False for e in d.get('evidence', {}).values()))")"
[[ $rc != 0 && "$(git -C "$C" rev-parse main)" == "$BASE_RR" && "$RRSTATE" == True && "$OUT" != *Traceback* ]] && c=0 || c=1; ok $c "local merge refuses PR description lacking the exact VERDICT: CLEAR instruction" "rc=$rc review_request_ok_false=$RRSTATE"
evidence 1 cand_rr CLEAR
OUT="$(FAKEGH_DIR="$GH" PATH="$GH/bin:$PATH" "${CTL[@]}" merge --candidate-branch cand_rr --github-repo o/r --pr 1 --reviewers rev-bot 2>&1)"; rc=$?
[[ $rc == 0 && "$(git -C "$C" rev-parse main)" != "$BASE_RR" ]] && c=0 || c=1; ok $c "local merge succeeds once the description carries the review request" "rc=$rc"


# PR gate (as run by the PR workflow, which passes the PR description) enforces the review request
RP="$SCRATCH/rrepo"; new_repo "$RP"
git -C "$RP" checkout -q -b feat main
printf 'def add(a, b):\n    return a + b  # rp\n' > "$RP/src/app.py"
printf 'def test_rp():\n    assert True\n' > "$RP/tests/test_rp.py"
printf -- '- [ ] rp regression covered by test_rp\n' >> "$RP/playbooks/core.md"
commit_all "$RP" rp
RC_NOBODY="$(pg "$RP" main HEAD)"
printf 'Please review.\n' > "$RR/pg-plain.md"
RC_PLAIN="$(pg "$RP" main HEAD "$RR/pg-plain.md")"
RC_FULL="$(pg "$RP" main HEAD "$PROMPT_F")"
RC_MISSINGFILE="$(pg "$RP" main HEAD "$RR/does-not-exist.md")"
[[ "$RC_NOBODY" == 0 ]] && c=0 || c=1; ok $c "pr-playbook-gate without a PR body file keeps its existing behaviour" "rc=$RC_NOBODY"
[[ "$RC_PLAIN" != 0 ]] && c=0 || c=1; ok $c "pr-playbook-gate fails a PR description lacking the verdict instruction" "rc=$RC_PLAIN"
[[ "$RC_FULL" == 0 ]] && c=0 || c=1; ok $c "pr-playbook-gate passes a PR description carrying the full review request" "rc=$RC_FULL"
[[ "$RC_MISSINGFILE" != 0 ]] && c=0 || c=1; ok $c "pr-playbook-gate fails closed when the supplied PR body file is missing" "rc=$RC_MISSINGFILE"

echo ""
echo "CORRECTIONS SUMMARY: $PASS/$((PASS+FAILN)) passed, $FAILN failed"
[[ $FAILN == 0 ]]
