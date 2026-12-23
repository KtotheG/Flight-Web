# Playbook: <Job Name> (v1.0)

**Factory Pin:** v4.5 Final  
**Owner:** `<lead-agent>`  
**Risk Tier:** Tier 2 (elevate to Tier 3 for releases, workflows, or gates)

## GOAL
One crisp sentence defining the exact user-visible or operational outcome.

## STEPS
1. Verify free local runners are online (`scripts/stall-watchdog.sh` or runner status check).
2. Execute edits via deterministic `scripts/anchored-repair.py` or `<local-ai-runner>`.
3. Run the full 6-lens pre-push sweep on `<local-ci-runner>` and `<local-ai-runner>`.
4. Run `scripts/exec-bit-check.sh`, `scripts/base-diff-gate.sh`, and `scripts/pr-playbook-gate.sh`.
5. Open PR with `references/exhaustive-review-prompt.md` (Hard Cap: Max 2 review rounds).
6. Require an allowlisted independent reviewer's structured `VERDICT: CLEAR` line on the exact head SHA (`scripts/review-verdict-gate.sh --github-repo <owner>/<repo> --pr <n> --head <sha> --reviewers <csv>`).
7. Stage on `<staging-branch>`, verify tree-hash parity, promote to `<live-branch>`, and run live post-deploy smoke.

## RULES
- Follow Factory v4.5 Final Tier-0 Hard Laws (no inline paid coding while free runners are idle; max 2 review rounds).
- Every escaped bug adds a named permanent regression check in `toolbox/` and a new `DONE MEANS` marker below in the same PR.
- Do not modify, delete, rename, or add files under `scripts/`, `toolbox/`, or `.github/workflows/` without controller-verified owner approval.
- A `PLAYBOOK-EXEMPT` scope must cover every changed code file in the PR.

## DONE MEANS
- [ ] `scripts/exec-bit-check.sh` exits 0.
- [ ] `scripts/base-diff-gate.sh origin/main` exits 0 (zero stale-base drift).
- [ ] `scripts/pr-playbook-gate.sh origin/main HEAD` exits 0.
- [ ] All unit, integration, and browser visual/DOM control-scoping suites pass (`>= min_count`, 0 skipped).
- [ ] Bug-fix regression test is red on base for a real assertion failure (not a missing-module import error) and green on the candidate.
- [ ] Local-LLM chunked audit reports `call_failures = 0` and `findings_count = 0`.
- [ ] Allowlisted independent exact-head reviewer (different AI family) reports a structured line `VERDICT: CLEAR` within <= 2 rounds, and no later allowlisted review on that SHA is non-CLEAR.
- [ ] Live post-promotion HTTP/DOM smoke check verified and rollback SHA recorded.
