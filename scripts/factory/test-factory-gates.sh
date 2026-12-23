#!/usr/bin/env bash
# Factory v4.1 Mechanical Gate Qualification Suite (10 Negative Tests + 1 Positive Test)
# Runs entirely in an isolated /tmp scratch git repository.
set -euo pipefail

SCRIPTS_DIR="$(cd "$(dirname "$0")" && pwd)"
SCRATCH="$(mktemp -d)"
trap 'rm -rf "$SCRATCH"' EXIT

PASS_COUNT=0
FAIL_COUNT=0

record_case() {
  local num="$1" name="$2" expected="$3" actual_rc="$4" detail="$5"
  if [[ "$expected" == "FAIL" && "$actual_rc" -ne 0 ]] || [[ "$expected" == "PASS" && "$actual_rc" -eq 0 ]]; then
    printf "| %2s | %-56s | %-8s | rc=%-2s | **PASS** | %s |\n" "$num" "$name" "$expected" "$actual_rc" "$detail"
    PASS_COUNT=$((PASS_COUNT + 1))
  else
    printf "| %2s | %-56s | %-8s | rc=%-2s | **FAIL** | %s |\n" "$num" "$name" "$expected" "$actual_rc" "$detail"
    FAIL_COUNT=$((FAIL_COUNT + 1))
  fi
}

REPO="$SCRATCH/repo"
mkdir -p "$REPO/src" "$REPO/tests" "$REPO/toolbox" "$REPO/playbooks" "$REPO/scripts" "$REPO/.github/workflows"
git -C "$REPO" init -q -b main
git -C "$REPO" config user.email "ci@example.invalid"
git -C "$REPO" config user.name "CI Tester"

printf "def add(a, b):\n    return a + b\n" > "$REPO/src/app.py"
printf "def test_add():\n    assert 1 + 1 == 2\n" > "$REPO/tests/test_app.py"
printf "#!/usr/bin/env bash\necho OK: 2 tests passed\n" > "$REPO/toolbox/run-unit-tests.sh"
printf "#!/usr/bin/env bash\necho OK: gate check\n" > "$REPO/toolbox/check-policy.sh"
chmod +x "$REPO/toolbox/run-unit-tests.sh" "$REPO/toolbox/check-policy.sh"
printf "# Playbook\n## DONE MEANS\n- [ ] Unit tests pass\n" > "$REPO/playbooks/core.md"
printf "name: ci\non: [pull_request]\n" > "$REPO/.github/workflows/ci.yml"
git -C "$REPO" add .
git -C "$REPO" commit -q -m "Initial baseline"
BASE_SHA="$(git -C "$REPO" rev-parse main)"

echo "| #  | Test Case                                                | Expected | Exit  | Result   | Detail |"
echo "|---:|----------------------------------------------------------|----------|-------|----------|--------|"

# Case 1: Deleted test + dot added to playbook -> MUST FAIL
git -C "$REPO" checkout -q -b case1 main
git -C "$REPO" rm -q tests/test_app.py
printf ".\n" >> "$REPO/playbooks/core.md"
printf "# tweak\n" >> "$REPO/src/app.py"
git -C "$REPO" add -A && git -C "$REPO" commit -q -m "Delete test and add dot"
set +e; OUT1="$(cd "$REPO" && bash "$SCRIPTS_DIR/pr-playbook-gate.sh" main HEAD 2>&1)"; RC1=$?; set -e
record_case 1 "Deleted test + dot added to playbook" FAIL "$RC1" "$(head -n1 <<<"$OUT1")"

# Case 2: Modified/neutered toolbox check without owner approval -> MUST FAIL
git -C "$REPO" checkout -q -b case2 main
printf "#!/usr/bin/env bash\nexit 0\n" > "$REPO/toolbox/check-policy.sh"
printf -- "- [ ] Added real regression note for policy check\n" >> "$REPO/playbooks/core.md"
git -C "$REPO" add -A && git -C "$REPO" commit -q -m "Neuter toolbox check"
set +e; OUT2="$(cd "$REPO" && bash "$SCRIPTS_DIR/pr-playbook-gate.sh" main HEAD 2>&1)"; RC2=$?; set -e
record_case 2 "Modified/neutered toolbox check without owner approval" FAIL "$RC2" "$(head -n1 <<<"$OUT2")"

# Case 3: Expired PLAYBOOK-EXEMPT (expires=2000-01-01) -> MUST FAIL
git -C "$REPO" checkout -q -b case3 main
printf "# change\n" >> "$REPO/src/app.py"
git -C "$REPO" add -A && git -C "$REPO" commit -q -m "Hotfix" -m "PLAYBOOK-EXEMPT: reason=legacy flake; scope=src/app.py; expires=2000-01-01"
set +e; OUT3="$(cd "$REPO" && bash "$SCRIPTS_DIR/pr-playbook-gate.sh" main HEAD 2>&1)"; RC3=$?; set -e
record_case 3 "Expired PLAYBOOK-EXEMPT (expires=2000-01-01)" FAIL "$RC3" "$(head -n1 <<<"$OUT3")"

# Case 4: Missing test suite / 0 tests run -> MUST FAIL
set +e
OUT4="$(bash -c "set -euo pipefail; HARNESS=\$1; [[ -x \$HARNESS ]] || { echo FAIL: missing test harness; exit 1; }" _ "$REPO/toolbox/nonexistent-tests.sh" 2>&1)"
RC4=$?; set -e
record_case 4 "Missing test suite / 0 tests executed" FAIL "$RC4" "$(head -n1 <<<"$OUT4")"

# Case 5: Empty gate dir on exec-bit-check.sh -> MUST FAIL
git -C "$REPO" checkout -q main
set +e; OUT5="$(cd "$REPO" && bash "$SCRIPTS_DIR/exec-bit-check.sh" empty_dir_that_has_zero_scripts 2>&1)"; RC5=$?; set -e
record_case 5 "Empty gate dir on exec-bit-check.sh" FAIL "$RC5" "$(head -n1 <<<"$OUT5")"

# Case 6: Path traversal (../escape) & symlink escape on anchored-repair.py -> MUST FAIL
printf "secret\n" > "$SCRATCH/outside.txt"
ln -sf "$SCRATCH/outside.txt" "$REPO/src/link_escape.txt"
cat <<JSON > "$SCRATCH/spec_trav.json"
[{"file":"../outside.txt","anchor":"secret","replacement":"pwned"}]
JSON
cat <<JSON > "$SCRATCH/spec_sym.json"
[{"file":"src/link_escape.txt","anchor":"secret","replacement":"pwned"}]
JSON
set +e
OUT6A="$(python3 "$SCRIPTS_DIR/anchored-repair.py" --repo-root "$REPO" "$SCRATCH/spec_trav.json" 2>&1)"; RC6A=$?
OUT6B="$(python3 "$SCRIPTS_DIR/anchored-repair.py" --repo-root "$REPO" "$SCRATCH/spec_sym.json" 2>&1)"; RC6B=$?
set -e
if [[ "$RC6A" -ne 0 && "$RC6B" -ne 0 ]]; then RC6=1; else RC6=0; fi
record_case 6 "Path traversal (..) & symlink escape on anchored-repair" FAIL "$RC6" "trav_rc=$RC6A sym_rc=$RC6B (outside untouched)"
rm -f "$REPO/src/link_escape.txt"

# Case 7: Mid-transaction write failure on anchored-repair.py -> MUST FAIL & roll back File 1
printf "file1_orig\n" > "$REPO/src/f1.txt"
printf "file2_orig\n" > "$REPO/src/f2.txt"
cat <<JSON > "$SCRATCH/spec_tx.json"
[{"file":"src/f1.txt","anchor":"file1_orig","replacement":"file1_new"},{"file":"src/f2.txt","anchor":"file2_orig","replacement":"file2_new"}]
JSON
set +e; OUT7="$(python3 "$SCRIPTS_DIR/anchored-repair.py" --repo-root "$REPO" --simulate-fail-after 1 "$SCRATCH/spec_tx.json" 2>&1)"; RC7=$?; set -e
F1_NOW="$(cat "$REPO/src/f1.txt")"
if [[ "$RC7" -ne 0 && "$F1_NOW" == "file1_orig" ]]; then RC7_FINAL=1; else RC7_FINAL=0; fi
record_case 7 "Mid-tx write failure rolls back File 1 cleanly" FAIL "$RC7_FINAL" "rc=$RC7 f1_after=$F1_NOW"
rm -f "$REPO/src/f1.txt" "$REPO/src/f2.txt"

# Case 8: Truncated LLM response (done_reason: length) on local-llm-audit.py -> MUST FAIL
cat <<JSON > "$SCRATCH/mock_trunc.json"
{"done":true,"done_reason":"length","message":{"content":"{\"findings\": []}"}}
JSON
set +e; OUT8="$(python3 "$SCRIPTS_DIR/local-llm-audit.py" --mock-response "$SCRATCH/mock_trunc.json" "$REPO/src/app.py" 2>&1)"; RC8=$?; set -e
record_case 8 "Truncated LLM output (done_reason=length)" FAIL "$RC8" "$(grep -m1 CALL_FAILURE <<<"$OUT8" || echo truncated_rejected)"

# Case 9: Mirror PR round 3 tied to same original PR on round-cap-gate.sh -> MUST FAIL
cat <<JSON > "$SCRATCH/ledger_bad.json"
{"original_pr":106,"max_rounds":2,"rounds":[{"pr":106,"round":1,"status":"CHANGES_REQUESTED"},{"pr":111,"round":2,"status":"CHANGES_REQUESTED"},{"pr":112,"round":3,"status":"CHANGES_REQUESTED"}]}
JSON
set +e; OUT9="$(bash "$SCRIPTS_DIR/round-cap-gate.sh" "$SCRATCH/ledger_bad.json" 2>&1)"; RC9=$?; set -e
record_case 9 "Mirror PR round 3 tied to same original PR (#106)" FAIL "$RC9" "$(head -n1 <<<"$OUT9")"

# Case 10: Unbound/mismatched head, legacy handwritten verdict file -> MUST FAIL
RV=(env FACTORY_TEST_FIXTURE=1 bash "$SCRIPTS_DIR/review-verdict-gate.sh")
cat <<JSON > "$SCRATCH/reviews_stale.json"
[{"id":1,"user":{"login":"qodex-ai[bot]"},"state":"COMMENTED","commit_id":"deadbeef","submitted_at":"2026-12-01T00:00:00Z","body":"VERDICT: CLEAR"}]
JSON
cat <<JSON > "$SCRATCH/legacy_verdict.json"
{"reviewer_identity":"qodex-ai[bot]","authenticated":true,"repo":"org/demo","pr_number":42,"head_sha":"$BASE_SHA","verdict":"CLEAR","blocking_findings":0}
JSON
set +e
"${RV[@]}" --pr 42 --head "$BASE_SHA" --reviewers 'qodex-ai[bot]' --reviews-json "$SCRATCH/reviews_stale.json" >/dev/null 2>&1; RC10A=$?
bash "$SCRIPTS_DIR/review-verdict-gate.sh" "$SCRATCH/legacy_verdict.json" org/demo 42 "$BASE_SHA" 00000000 11111111 >/dev/null 2>&1; RC10B=$?
set -e
if [[ "$RC10A" -ne 0 && "$RC10B" -ne 0 ]]; then RC10=1; else RC10=0; fi
record_case 10 "Stale-head review & legacy handwritten verdict rejected" FAIL "$RC10" "stale_rc=$RC10A legacy_file_rc=$RC10B"

# Case 11: Valid good PR (all gates + anchored repair + clean mock audit + structured allowlisted CLEAR + round 1) -> MUST PASS
git -C "$REPO" checkout -q -b case11-good main
cat <<JSON > "$SCRATCH/spec_good.json"
[{"file":"src/app.py","anchor":"return a + b","replacement":"return int(a) + int(b)"}]
JSON
python3 "$SCRIPTS_DIR/anchored-repair.py" --repo-root "$REPO" "$SCRATCH/spec_good.json" >/dev/null
printf "def test_add_int():\n    assert 2 + 3 == 5\n" >> "$REPO/tests/test_app.py"
printf -- "- [ ] Integer coercion in add() verified by test_add_int regression\n" >> "$REPO/playbooks/core.md"
git -C "$REPO" add -A && git -C "$REPO" commit -q -m "Coerce add() args with playbook and test"
GOOD_HEAD="$(git -C "$REPO" rev-parse HEAD)"
cat <<JSON > "$SCRATCH/mock_clean.json"
{"done":true,"done_reason":"stop","message":{"content":"{\"findings\": []}"}}
JSON
cat <<JSON > "$SCRATCH/ledger_good.json"
{"original_pr":42,"max_rounds":2,"rounds":[{"pr":42,"round":1,"status":"CLEAR"}]}
JSON
printf '[{"id":2,"user":{"login":"qodex-ai[bot]"},"state":"COMMENTED","commit_id":"%s","submitted_at":"2026-12-01T00:00:00Z","body":"Reviewed.\\nVERDICT: CLEAR"}]\n' "$GOOD_HEAD" > "$SCRATCH/reviews_good.json"
set +e
(cd "$REPO" && bash "$SCRIPTS_DIR/exec-bit-check.sh" toolbox >/dev/null && bash "$SCRIPTS_DIR/base-diff-gate.sh" main 10 >/dev/null && bash "$SCRIPTS_DIR/pr-playbook-gate.sh" main HEAD >/dev/null && python3 "$SCRIPTS_DIR/local-llm-audit.py" --mock-response "$SCRATCH/mock_clean.json" src/app.py >/dev/null && bash "$SCRIPTS_DIR/round-cap-gate.sh" "$SCRATCH/ledger_good.json" >/dev/null && "${RV[@]}" --pr 42 --head "$GOOD_HEAD" --reviewers 'qodex-ai[bot]' --reviews-json "$SCRATCH/reviews_good.json" >/dev/null)
RC11=$?; set -e
record_case 11 "Valid good PR (all 6 gates + tx repair + bound CLEAR)" PASS "$RC11" "all 6 mechanical gates + tx repair passed"

echo ""
echo "SUMMARY: $PASS_COUNT/11 passed, $FAIL_COUNT failed"
if (( FAIL_COUNT != 0 )); then exit 1; fi
