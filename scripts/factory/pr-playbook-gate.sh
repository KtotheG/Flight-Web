#!/usr/bin/env bash
# Mechanical Fail-Closed Gate: pr-playbook-gate.sh (v4.5 Final, corrected)
# 1) Hard-fails if ANY test file (anywhere in repo), toolbox/, playbooks/, scripts/, .github/workflows/, or dependency manifest is deleted,
#    or if a protected file is renamed away (including renamed gate scripts).
# 2) All files under scripts/, toolbox/ and .github/workflows/ (including NEW workflows/scripts and renamed gates), and dependency
#    manifests, are Tier-3 protected: any add/modify/delete/rename/type change requires CONTROLLER_VERIFIED_OWNER_APPROVAL=1,
#    set only by the trusted controller after verifying the owner's APPROVED review on the exact head SHA.
#    Commit-message / PR-body OWNER-APPROVED-GATE-CHANGE text is ignored (spoofable).
# 3) Disabling, skipping, or weakening an existing test (added skip/xfail markers, removed assertions, removed test functions)
#    fails unless owner-approved.
# 4) Hard-fails if executable files or code scripts are hidden under docs/.
# 5) PLAYBOOK-EXEMPT is validated strictly (reason=, scope=, today <= expires <= today+14d UTC) and its scope must cover
#    EVERY changed code file. An exemption never bypasses protected-file or weakened-test checks.
# 6) Rejects trivial/punctuation-only playbook edits and net-negative test diffs; zero || true on git diff.
set -euo pipefail

BASE_REF="${1:-origin/main}"
HEAD_REF="${2:-HEAD}"
PR_BODY_FILE="${3:-}"

# 7) Review-request gate (v4.5 corrected): when the PR description is supplied (the PR gate workflow
#    always supplies it), it must carry the exhaustive review request and the exact verdict instruction
#    ("The only accepted passing verdict is the exact line VERDICT: CLEAR" / "VERDICT: NOT CLEAR").
if [[ -n "$PR_BODY_FILE" ]]; then
  if [[ ! -f "$PR_BODY_FILE" ]]; then
    echo "FAIL: PR body file not found: $PR_BODY_FILE" >&2; exit 2
  fi
  if ! bash "$(dirname "$0")/review-request-gate.sh" "$PR_BODY_FILE"; then
    echo "FAIL: pull request description must include references/exhaustive-review-prompt.md with the exact VERDICT: CLEAR / VERDICT: NOT CLEAR instruction." >&2
    exit 1
  fi
fi

if ! git rev-parse --verify "$BASE_REF" >/dev/null 2>&1; then
  echo "FAIL: base ref not found: $BASE_REF" >&2; exit 2
fi
if ! git rev-parse --verify "$HEAD_REF" >/dev/null 2>&1; then
  echo "FAIL: head ref not found: $HEAD_REF" >&2; exit 2
fi

STATUS_LINES="$(git diff --name-status -M "$BASE_REF...$HEAD_REF")"
if [[ -z "$STATUS_LINES" ]]; then
  echo "OK: no changed files between $BASE_REF and $HEAD_REF"; exit 0
fi

META_TEXT="$(git log --format=%B "$BASE_REF..$HEAD_REF")"
if [[ -n "$PR_BODY_FILE" && -f "$PR_BODY_FILE" ]]; then
  META_TEXT="${META_TEXT}"$'\n'"$(cat "$PR_BODY_FILE")"
fi

HAS_OWNER_GATE_APPROVAL=0
if [[ "${CONTROLLER_VERIFIED_OWNER_APPROVAL:-0}" == "1" ]]; then
  HAS_OWNER_GATE_APPROVAL=1
  echo "NOTE: protected-file modification allowed by controller-verified owner approval (exact head)." >&2
fi
if grep -Eq "OWNER-APPROVED-GATE-CHANGE" <<<"$META_TEXT"; then
  echo "NOTE: ignoring OWNER-APPROVED-GATE-CHANGE text in commit/PR body (spoofable; not an approval)." >&2
fi

export GATE_STATUS="$STATUS_LINES" GATE_BASE="$BASE_REF" GATE_HEAD="$HEAD_REF" GATE_APPROVED="$HAS_OWNER_GATE_APPROVAL" GATE_META="$META_TEXT"
python3 - <<'PY'
import datetime, fnmatch, os, re, subprocess, sys

status_lines = os.environ["GATE_STATUS"]
base, head = os.environ["GATE_BASE"], os.environ["GATE_HEAD"]
approved = os.environ["GATE_APPROVED"] == "1"
meta = os.environ["GATE_META"]

def git(*a):
    return subprocess.run(["git", *a], capture_output=True, text=True, check=True).stdout

TEST_RX = re.compile(r"(^|/)(test_[^/]+\.(py|js|cjs|mjs|ts|sh)|[^/]+(_test|\.test|\.spec|_spec)\.[^/]+$|conftest\.py$|(tests?)/[^/]+\.(py|js|cjs|mjs|ts|tsx|sh|rb|go|rs|java|kt)$)")
MANIFEST_RX = re.compile(r"(^|/)(package\.json|requirements\.txt|pyproject\.toml|go\.mod|Cargo\.toml)$")
FACTORY_RX = re.compile(r"^(scripts/|toolbox/|\.github/workflows/)")
PLAYBOOK_RX = re.compile(r"^playbooks/.+\.md$")
CODE_EXT_RX = re.compile(r"\.(sh|py|js|cjs|mjs|ts|tsx|rb|pl|exe)$")

def is_test(p): return bool(TEST_RX.search(p))
def is_tier3(p): return bool(FACTORY_RX.search(p)) or bool(MANIFEST_RX.search(p))
def is_protected_delete(p):
    return is_test(p) or is_tier3(p) or p.startswith("playbooks/")

def fail(msg):
    print("FAIL: " + msg, file=sys.stderr); sys.exit(1)

entries = []
for line in status_lines.splitlines():
    if not line.strip():
        continue
    parts = line.split("\t")
    st = parts[0][0]
    p1 = parts[1]
    p2 = parts[2] if len(parts) > 2 else None
    entries.append((st, p1, p2))

changed_code = []
playbooks, tests_or_toolbox = [], []
tier3_violations = []

for st, p1, p2 in entries:
    target = p2 or p1
    if st == "D" and is_protected_delete(p1):
        if is_tier3(p1) and approved:
            print(f"NOTE: protected factory file deleted with owner approval ({p1}).", file=sys.stderr)
        else:
            fail(f"protected test/gate/manifest deleted ({p1}).")
    if st == "R":
        src_prot = is_protected_delete(p1) or is_tier3(p1)
        dst_ok = is_protected_delete(p2 or "") and (not is_tier3(p1) or is_tier3(p2 or ""))
        if is_test(p1) and not is_test(p2 or "") and not dst_ok:
            fail(f"test file renamed to a non-test name ({p1} -> {p2}).")
        if src_prot and not dst_ok and not (is_tier3(p1) and approved):
            fail(f"protected file renamed out of protected scope ({p1} -> {p2}).")
        if (is_tier3(p1) or is_tier3(p2 or "")) and not approved:
            fail(f"protected factory file renamed without controller-verified owner approval ({p1} -> {p2}).")
    touched = {p1, target}
    if st in ("A", "M", "T", "C") and any(is_tier3(p) for p in touched) and not approved:
        tier3_violations.append(target)
    if target.startswith("docs/") and st != "D":
        out = git("ls-tree", head, "--", target).split()
        mode = out[0] if out else ""
        if mode in ("100755", "120000") or CODE_EXT_RX.search(target):
            fail(f"executable or script hidden under docs/ ({target}, mode={mode}).")
    if PLAYBOOK_RX.search(target) and st != "D":
        playbooks.append(target)
    elif (target.startswith(("toolbox/", "tests/")) or is_test(target)) and st != "D":
        tests_or_toolbox.append(target)
    if not (target == "README.md" or target.startswith(("docs/", "playbooks/")) or target.endswith(".md")):
        changed_code.append(target)
    if st == "R" and not (p1.endswith(".md") or p1.startswith(("docs/", "playbooks/"))):
        changed_code.append(p1)

if tier3_violations:
    fail("protected factory file(s) under scripts/, toolbox/ or .github/workflows/ (or manifests) added/modified without controller-verified owner approval: " + ", ".join(sorted(set(tier3_violations))))

SKIP_RX = re.compile(r"(skipTest|unittest\.skip|@skip\b|skipIf|skipUnless|pytest\.skip|pytest\.mark\.skip|pytest\.mark\.xfail|\bxfail\b|\.skip\(|\bxit\(|\bxdescribe\(|\bt\.Skip\(|#\[ignore\]|@Disabled|@Ignore)")
ASSERT_RX = re.compile(r"(\bassert\b|self\.assert\w*|expect\(|\bshould\b|XCTAssert)")
TESTDEF_RX = re.compile(r"^\s*(async\s+)?(def\s+test\w*|(it|test)\s*\(|func\s+Test\w*)")
weakened = []
for st, p1, p2 in entries:
    if st not in ("M", "R"):
        continue
    if not (is_test(p1) or is_test(p2 or "")):
        continue
    paths = [p1] + ([p2] if p2 else [])
    d = git("diff", "-U0", "-M", f"{base}...{head}", "--", *paths)
    added = [l[1:] for l in d.splitlines() if l.startswith("+") and not l.startswith("+++")]
    removed = [l[1:] for l in d.splitlines() if l.startswith("-") and not l.startswith("---")]
    reasons = []
    if any(SKIP_RX.search(l) for l in added):
        reasons.append("skip/xfail marker added")
    def count(ref, path, rx):
        try:
            txt = git("show", f"{ref}:{path}")
        except subprocess.CalledProcessError:
            return 0
        return sum(1 for l in txt.splitlines() if rx.search(l))
    mb = git("merge-base", base, head).strip()
    ra, aa = count(mb, p1, ASSERT_RX), count(head, p2 or p1, ASSERT_RX)
    if aa < ra:
        reasons.append(f"assertions removed (before={ra}, after={aa})")
    try:
        head_txt = git("show", f"{head}:{p2 or p1}")
    except subprocess.CalledProcessError:
        head_txt = ""
    d0 = git("diff", "-U0", "-M", f"{base}...{head}", "--", p1, *([p2] if p2 else []))
    removed_asserts = [l[1:].strip() for l in d0.splitlines() if l.startswith("-") and not l.startswith("---") and ASSERT_RX.search(l)]
    gone = [l for l in removed_asserts if l not in head_txt]
    if gone and aa >= ra:
        reasons.append(f"{len(gone)} existing assertion(s) removed or replaced")
    rt, at = count(mb, p1, TESTDEF_RX), count(head, p2 or p1, TESTDEF_RX)
    if at < rt:
        reasons.append(f"test functions removed (before={rt}, after={at})")
    if reasons:
        weakened.append(f"{p2 or p1}: " + "; ".join(reasons))
if weakened and not approved:
    fail("existing test disabled, skipped, or weakened without controller-verified owner approval: " + " | ".join(weakened))

exempt = [l for l in meta.splitlines() if l.strip().startswith("PLAYBOOK-EXEMPT:")]
if exempt:
    line = exempt[0].strip()
    m_exp = re.search(r"\bexpires=(\d{4}-\d{2}-\d{2})\b", line)
    m_rsn = re.search(r"\breason=([^;]+)", line)
    m_scp = re.search(r"\bscope=([^;]+)", line)
    if not (m_exp and m_rsn and m_scp):
        fail("malformed PLAYBOOK-EXEMPT (must include reason=<text>; scope=<path[,path...]>; expires=YYYY-MM-DD)")
    if len(m_rsn.group(1).strip()) < 5:
        fail("PLAYBOOK-EXEMPT reason is too short")
    try:
        exp = datetime.date.fromisoformat(m_exp.group(1))
    except ValueError:
        fail("PLAYBOOK-EXEMPT expires is not a real date")
    today = datetime.datetime.now(datetime.timezone.utc).date()
    if exp < today:
        fail(f"PLAYBOOK-EXEMPT expired ({exp.isoformat()} < {today.isoformat()} UTC)")
    if exp > today + datetime.timedelta(days=14):
        fail(f"PLAYBOOK-EXEMPT expires too far out ({exp.isoformat()} > +14 days)")
    scopes = [s.strip() for s in re.split(r"[,\s]+", m_scp.group(1).strip()) if s.strip()]
    if not scopes:
        fail("PLAYBOOK-EXEMPT scope is empty")
    def covered(path):
        for s in scopes:
            s2 = s.rstrip("/")
            if path == s2 or path.startswith(s2 + "/") or fnmatch.fnmatchcase(path, s):
                return True
        return False
    uncovered = sorted({p for p in changed_code if not covered(p)})
    if uncovered:
        fail("PLAYBOOK-EXEMPT scope does not cover every changed code file: " + ", ".join(uncovered))
    print(f"OK: valid PLAYBOOK-EXEMPT verified (expires={exp.isoformat()}, scope covers all changed code files)")
    sys.exit(0)

if not changed_code:
    print("OK: docs/playbooks-only change; no Toolbox regression gate required."); sys.exit(0)
if not playbooks:
    fail("material code change is missing a playbooks/*.md RULES / DONE MEANS update.")
if not tests_or_toolbox:
    fail("material code change is missing a non-deleted toolbox/ or regression test update.")

pb = git("diff", "-U0", f"{base}...{head}", "--", *playbooks)
added = [l[1:] for l in pb.splitlines() if l.startswith("+") and not l.startswith("+++")]
alnum = re.findall(r"[A-Za-z0-9]{2,}", " ".join(added))
if len(" ".join(alnum)) < 15:
    fail("trivial or punctuation-only playbook edit rejected.")

tt = git("diff", "-U0", f"{base}...{head}", "--", *tests_or_toolbox)
added = [l[1:].strip() for l in tt.splitlines() if l.startswith("+") and not l.startswith("+++")]
removed = [l[1:].strip() for l in tt.splitlines() if l.startswith("-") and not l.startswith("---")]
ma = [l for l in added if re.search(r"[A-Za-z0-9_]{3,}", l) and not l.startswith("#")]
mr = [l for l in removed if re.search(r"[A-Za-z0-9_]{3,}", l) and not l.startswith("#")]
if len(ma) == 0 or len(ma) < len(mr):
    fail(f"test/toolbox diff is net-negative or empty (added={len(ma)}, removed={len(mr)}).")

print("OK: Playbook + Toolbox/regression updates verified (v4.5 corrected fail-closed).")
PY
