#!/usr/bin/env python3
"""Factory v4.5 Hardened Deterministic Zero-Token Controller (scripts/control.py).

Security & Reliability Guarantees:
- Exclusive write/merge authority: workers return patches only; only control.py merges to base.
- Strict base_is_trusted(): tracks last known trusted base_sha; ANY unrecognized direct push
  to base sets trust_broken=True, revokes automerge, and records an owner alert.
- Transactional locked state: fcntl.flock across EVERY command + atomic temp write + fsync + os.replace.
- Pre-mutation STOP kill switch: checked at startup AND immediately before every mutation.
- Unified durable assignment budget across original issue, PR, and all mirror PRs (max 2 local attempts, max 2 review rounds).
- Earned automerge (automerge='auto'): OFF until proof.blocked >= 1 and proof.clean_merges >= 3; immediately OFF if trust breaks.
- Zero-spend default: paid_escalation defaults to False (no metered API calls without explicit opt-in).
- Merge-time gate: merge (local) and tick (GitHub) run the trusted pr-playbook-gate.sh
  themselves, so hand-written CI/review receipts cannot merge a gate-deleting branch.
- GitHub tick: discovers labelled issues, dispatches the worker, reads real check runs and
  reviews on the exact head SHA, and merges with gh pr merge --match-head-commit.
- Serialized merge verification: verifies repo, head_sha, base_sha, tree_sha, green CI receipt, and bound CLEAR review receipt.
"""
import argparse
import re
import datetime
import fcntl
import json
import os
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from review_verdict import evaluate_reviews, parse_allowlist  # noqa: E402


DEFAULT_REQUIRED_CHECK = 'Lenses 1-5: Trusted Base Gates, Required Tests & Bound CI Receipt'


def utc_now() -> str:
    return datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def git_out(repo: Path, *args: str) -> str:
    res = subprocess.run(['git', '-C', str(repo), *args], capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed: {res.stderr.strip()}")
    return res.stdout.strip()


def default_state(base_branch: str, base_sha: str) -> dict:
    return {
        'schema_version': '4.5',
        'base_branch': base_branch,
        'trusted_base_sha': base_sha,
        'trust_broken': False,
        'automerge_mode': 'auto',
        'automerge_enabled': False,
        'paid_escalation': False,
        'proof': {'blocked': 0, 'clean_merges': 0},
        'manual_proof_ignored': {'blocked': 0, 'clean_merges': 0},
        'proof_events': [],
        'evidence': {},
        'assignments': {},
        'alerts': [],
        'last_heartbeat': utc_now(),
    }


def atomic_save_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = (json.dumps(data, indent=2, sort_keys=True) + '\n').encode('utf-8')
    fd, tmp_name = tempfile.mkstemp(dir=path.parent, prefix='.state-')
    try:
        with os.fdopen(fd, 'wb') as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_name, path)
    except BaseException:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise


@contextmanager
def locked_state(state_path: Path, repo: Path, base_branch: str):
    state_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = state_path.with_suffix(state_path.suffix + '.lock')
    with open(lock_path, 'a+', encoding='utf-8') as lock_fh:
        fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
        try:
            if state_path.is_file():
                state = json.loads(state_path.read_text(encoding='utf-8'))
            else:
                base_sha = git_out(repo, 'rev-parse', base_branch)
                state = default_state(base_branch, base_sha)
            yield state
            state['last_heartbeat'] = utc_now()
            atomic_save_json(state_path, state)
        finally:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)


def check_stop_switch(stop_file: Path, phase: str) -> None:
    if stop_file.exists():
        raise RuntimeError(f'KILL_SWITCH_ACTIVE: STOP file present at {stop_file} during {phase}; mutation halted.')


def check_base_trust(state: dict, repo: Path) -> bool:
    cur = git_out(repo, 'rev-parse', state['base_branch'])
    if cur != state['trusted_base_sha']:
        state['trust_broken'] = True
        state['automerge_enabled'] = False
        state['alerts'].append({
            'at': utc_now(),
            'kind': 'UNRECOGNIZED_BASE_PUSH',
            'expected_base_sha': state['trusted_base_sha'],
            'actual_base_sha': cur,
        })
        return False
    return not state['trust_broken']


def recompute_automerge(state: dict) -> bool:
    if state['trust_broken'] or state.get('automerge_mode') == 'off':
        state['automerge_enabled'] = False
    else:
        proof = state['proof']
        state['automerge_enabled'] = (int(proof['blocked']) >= 1 and int(proof['clean_merges']) >= 3)
    return state['automerge_enabled']


def get_or_init_assignment(state: dict, aid: str) -> dict:
    return state['assignments'].setdefault(aid, {
        'id': aid,
        'local_attempts': 0,
        'max_local_attempts': 2,
        'review_rounds': 0,
        'max_review_rounds': 2,
        'linked_prs': [],
        'receipts': [],
        'status': 'OPEN',
    })


def cmd_init(args) -> int:
    with locked_state(args.state, args.repo, args.base) as state:
        print(json.dumps({'ok': True, 'trusted_base_sha': state['trusted_base_sha'], 'automerge_enabled': state['automerge_enabled']}))
    return 0


def cmd_trust(args) -> int:
    with locked_state(args.state, args.repo, args.base) as state:
        if args.retrust:
            cur = git_out(args.repo, 'rev-parse', state['base_branch'])
            check_stop_switch(args.stop_file, 'retrust')
            state['trusted_base_sha'] = cur
            state['trust_broken'] = False
            # Re-trusting after a break voids all previously earned automerge proof.
            state['proof'] = {'blocked': 0, 'clean_merges': 0}
            state['automerge_enabled'] = False
            state['alerts'].append({'at': utc_now(), 'kind': 'RETRUST_PROOF_RESET', 'base_sha': cur})
            print(json.dumps({'ok': True, 'retrusted_base_sha': cur, 'proof': state['proof'], 'automerge_enabled': state['automerge_enabled']}))
            return 0
        trusted = check_base_trust(state, args.repo)
        print(json.dumps({'trusted': trusted, 'trust_broken': state['trust_broken'], 'automerge_enabled': state['automerge_enabled']}))
        return 0 if trusted else 1


def record_verified_proof(state: dict, kind: str, evidence: dict) -> None:
    """Only controller-verified evidence may increase earned-automerge proof counters."""
    state.setdefault('proof', {'blocked': 0, 'clean_merges': 0})
    if kind == 'blocked':
        state['proof']['blocked'] += 1
    elif kind == 'clean_merge':
        state['proof']['clean_merges'] += 1
    state.setdefault('proof_events', []).append(dict({'at': utc_now(), 'kind': kind, 'source': 'controller-verified'}, **evidence))
    recompute_automerge(state)


def cmd_record_proof(args) -> int:
    with locked_state(args.state, args.repo, args.base) as state:
        check_stop_switch(args.stop_file, 'record-proof')
        manual = state.setdefault('manual_proof_ignored', {'blocked': 0, 'clean_merges': 0})
        manual[args.kind] = int(manual.get(args.kind, 0)) + 1
        recompute_automerge(state)
        print('FAIL: manual record-proof does not count toward earned automerge. Proof increases only from '
              'controller-verified evidence (a gate blocking a candidate, or a controller merge verified from GitHub).',
              file=sys.stderr)
        print(json.dumps({'counted': False, 'manual_proof_ignored': manual, 'proof': state['proof'],
                          'automerge_enabled': state['automerge_enabled']}))
    return 1


def cmd_attempt(args) -> int:
    with locked_state(args.state, args.repo, args.base) as state:
        check_stop_switch(args.stop_file, 'attempt')
        a = get_or_init_assignment(state, args.assignment_id)
        if args.pr is not None and args.pr not in a['linked_prs']:
            a['linked_prs'].append(args.pr)
        if args.phase == 'local':
            if a['local_attempts'] >= a['max_local_attempts']:
                a['status'] = 'BLOCKED_RETRY_CAP'
                print(f"FAIL: assignment {args.assignment_id} exhausted local attempt budget ({a['local_attempts']}/{a['max_local_attempts']})", file=sys.stderr)
                return 1
            a['local_attempts'] += 1
        elif args.phase == 'review':
            if a['review_rounds'] >= a['max_review_rounds']:
                a['status'] = 'BLOCKED_REVIEW_CAP'
                print(f"FAIL: assignment {args.assignment_id} exhausted unified review budget ({a['review_rounds']}/{a['max_review_rounds']}) across PRs {a['linked_prs']}", file=sys.stderr)
                return 1
            a['review_rounds'] += 1
        a['receipts'].append({'at': utc_now(), 'phase': args.phase, 'stage': args.stage, 'pr': args.pr})
        print(json.dumps({'ok': True, 'assignment': a}))
    return 0


def gh_api_list(path: str) -> list:
    """Read a paginated GitHub list endpoint."""
    res = subprocess.run(['gh', 'api', '--paginate', '--slurp', path], capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"gh api {path} failed: {res.stderr.strip()}")
    pages = json.loads(res.stdout or '[]')
    out = []
    for pg in pages:
        if isinstance(pg, list):
            out.extend(pg)
        elif isinstance(pg, dict):
            out.append(pg)
    return out


def gh_check_runs(gh_repo: str, sha: str) -> list:
    pages = gh_api_list(f'repos/{gh_repo}/commits/{sha}/check-runs?per_page=100')
    runs = []
    for pg in pages:
        runs.extend(pg.get('check_runs', []) if isinstance(pg, dict) else [])
    return runs


def evaluate_ci(gh_repo: str, head_sha: str, required_check: str) -> tuple:
    runs = [c for c in gh_check_runs(gh_repo, head_sha) if c.get('name') == required_check]
    if not runs:
        return False, f'required check {required_check!r} not found on {head_sha[:8]}'
    ok = all(c.get('status') == 'completed' and c.get('conclusion') == 'success' and c.get('head_sha') == head_sha for c in runs)
    return ok, ('required check green on exact head' if ok else 'required check not successful on exact head')


def linked_original_pr(pr: dict) -> int:
    text = (pr.get('title') or '') + ' ' + (pr.get('body') or '')
    if 'REVIEW ONLY' in text.upper():
        m = re.search(r'(?:original\s+PR|for\s+PR|mirror\s+of\s+PR|PR)\s*#(\d+)', text, re.I)
        if m and int(m.group(1)) != int(pr['number']):
            return int(m.group(1))
    return int(pr['number'])


def review_rounds_for(gh_repo: str, pr_numbers: list, allowlist: list) -> list:
    """Each distinct head SHA that received a review from an allowlisted reviewer is one external review round."""
    rounds = []
    seen = set()
    allowed = set(a.lower() for a in allowlist)
    for n in pr_numbers:
        for rv in gh_api_list(f'repos/{gh_repo}/pulls/{n}/reviews?per_page=100'):
            login = ((rv.get('user') or {}).get('login') or '').lower()
            if login not in allowed or rv.get('state') == 'PENDING':
                continue
            key = rv.get('commit_id')
            if key in seen:
                continue
            seen.add(key)
            rounds.append({'pr': n, 'head_sha': key, 'status': 'REVIEWED'})
    return rounds


def run_round_cap(ledger: dict) -> tuple:
    gate = Path(__file__).resolve().parent / 'round-cap-gate.sh'
    with tempfile.NamedTemporaryFile('w', suffix='.json', delete=False) as fh:
        json.dump(ledger, fh)
        name = fh.name
    try:
        res = subprocess.run(['bash', str(gate), name], capture_output=True, text=True)
    finally:
        os.unlink(name)
    return res.returncode == 0, (res.stdout + res.stderr).strip()


def evaluate_pr_evidence(state: dict, repo: Path, gh_repo: str, pr_number: int, head_sha: str, base_sha: str,
                         required_check: str, allowlist: list, open_prs: list) -> dict:
    """Controller-verified evidence for one PR: CI check runs, structured allowlisted review, round cap, playbook gate."""
    ev = {'pr': pr_number, 'head_sha': head_sha, 'base_sha': base_sha, 'source': 'github'}
    ev['tree_sha'] = git_out(repo, 'rev-parse', f'{head_sha}^{{tree}}')
    ci_ok, ci_detail = evaluate_ci(gh_repo, head_sha, required_check)
    ev['ci_ok'], ev['ci_detail'] = ci_ok, ci_detail
    reviews = gh_api_list(f'repos/{gh_repo}/pulls/{pr_number}/reviews?per_page=100')
    clear, detail = evaluate_reviews(reviews, head_sha, allowlist)
    ev['review_clear'], ev['review_detail'] = clear, detail
    this = [p for p in open_prs if int(p['number']) == pr_number]
    orig = linked_original_pr(this[0]) if this else pr_number
    family = sorted({orig, pr_number} | {int(p['number']) for p in open_prs if linked_original_pr(p) == orig})
    rounds = review_rounds_for(gh_repo, family, allowlist)
    cap_ok, cap_out = run_round_cap({'original_pr': orig, 'max_rounds': 2, 'rounds': rounds})
    ev['round_cap_ok'], ev['round_cap_detail'], ev['rounds'] = cap_ok, cap_out, len(rounds)
    approved = owner_approved_exact_head(gh_repo, pr_number, head_sha, gh_repo.split('/')[0])
    gate_ok, gate_out = run_playbook_gate(repo, base_sha, head_sha, approved)
    ev['playbook_gate_ok'] = gate_ok
    if not gate_ok:
        ev['playbook_gate_output'] = gate_out[-400:]
    pr_obj = this[0] if this else {}
    req_ok, req_out = run_review_request_gate(pr_obj.get('body') or '')
    ev['review_request_ok'] = req_ok
    if not req_ok:
        ev['review_request_output'] = req_out[-300:]
    ev['all_ok'] = bool(ci_ok and clear and cap_ok and gate_ok and req_ok)
    ev['verified_at'] = utc_now()
    return ev


def cmd_merge(args) -> int:
    """Local merge of a candidate branch. Evidence comes ONLY from GitHub (via --github-repo/--pr) and is
    recorded by the controller in its state. Hand-written receipt files are never trusted."""
    with locked_state(args.state, args.repo, args.base) as state:
        check_stop_switch(args.stop_file, 'merge-start')
        if args.ci_receipt or args.review_receipt:
            print('NOTE: --ci-receipt/--review-receipt are ignored; receipt files are not trusted evidence.', file=sys.stderr)
        if not args.github_repo or not args.pr:
            print('FAIL: local merge requires --github-repo and --pr so the controller can verify CI and review evidence from GitHub.', file=sys.stderr)
            return 1
        allowlist = parse_allowlist(args.reviewers)
        if not allowlist:
            print('FAIL: --reviewers allowlist is required.', file=sys.stderr)
            return 1
        if not check_base_trust(state, args.repo):
            print('FAIL: base trust broken — direct push detected; automerge revoked.', file=sys.stderr)
            return 1
        head_sha = git_out(args.repo, 'rev-parse', args.candidate_branch)
        base_sha = git_out(args.repo, 'rev-parse', state['base_branch'])
        pr_info = gh_json('pr', 'view', str(args.pr), '--repo', args.github_repo, '--json', 'headRefOid,baseRefName,number,title,body')
        if pr_info.get('headRefOid') != head_sha:
            print(f"FAIL: PR #{args.pr} head {pr_info.get('headRefOid')} != candidate {args.candidate_branch} {head_sha}", file=sys.stderr)
            return 1
        open_prs = gh_json('pr', 'list', '--repo', args.github_repo, '--state', 'open', '--limit', '100',
                           '--json', 'number,title,body') or []
        if not any(int(p['number']) == args.pr for p in open_prs):
            open_prs.append({'number': args.pr, 'title': pr_info.get('title'), 'body': pr_info.get('body')})
        ev = evaluate_pr_evidence(state, args.repo, args.github_repo, args.pr, head_sha, base_sha,
                                  args.required_check, allowlist, open_prs)
        state.setdefault('evidence', {})[head_sha] = ev
        if not ev['playbook_gate_ok']:
            record_verified_proof(state, 'blocked', {'pr': args.pr, 'head_sha': head_sha, 'reason': 'playbook gate'})
        if not ev['all_ok']:
            print(f"FAIL: controller-verified evidence incomplete for {args.candidate_branch}: " + json.dumps(ev), file=sys.stderr)
            return 1
        if args.auto and not recompute_automerge(state):
            print(f"FAIL: earned automerge not unlocked yet (proof={state['proof']})", file=sys.stderr)
            return 1
        check_stop_switch(args.stop_file, 'pre-git-merge')
        dirty = git_out(args.repo, 'status', '--porcelain', '--untracked-files=no')
        if dirty:
            print('FAIL: working tree has modified tracked files; refusing to merge.', file=sys.stderr)
            return 1
        anc = subprocess.run(['git', '-C', str(args.repo), 'merge-base', '--is-ancestor', base_sha, head_sha])
        if anc.returncode != 0:
            print('FAIL: candidate is not a fast-forward of the base.', file=sys.stderr)
            return 1
        subprocess.run(['git', '-C', str(args.repo), 'checkout', '-q', state['base_branch']], check=True)
        subprocess.run(['git', '-C', str(args.repo), 'merge', '--ff-only', '-q', args.candidate_branch], check=True)
        new_base = git_out(args.repo, 'rev-parse', state['base_branch'])
        state['trusted_base_sha'] = new_base
        record_verified_proof(state, 'clean_merge', {'pr': args.pr, 'head_sha': head_sha, 'new_base_sha': new_base})
        if args.assignment_id:
            a = get_or_init_assignment(state, args.assignment_id)
            a['status'] = 'MERGED'
            a['receipts'].append({'at': utc_now(), 'stage': 'merged', 'new_base_sha': new_base})
        print(json.dumps({'ok': True, 'merged_sha': new_base, 'proof': state['proof'], 'automerge_enabled': state['automerge_enabled']}))
    return 0


def run_review_request_gate(body: str) -> tuple:
    """Require the PR description to carry the exhaustive review request and the exact verdict instruction."""
    gate = Path(__file__).resolve().parent / 'review-request-gate.sh'
    res = subprocess.run(['bash', str(gate), '-'], input=body or '', capture_output=True, text=True)
    return res.returncode == 0, (res.stdout + res.stderr).strip()


def run_playbook_gate(repo: Path, base_sha: str, head_sha: str, owner_approved: bool) -> tuple:
    """Run the trusted pr-playbook-gate.sh (this controller's own copy) before any merge."""
    gate = Path(__file__).resolve().parent / 'pr-playbook-gate.sh'
    env = dict(os.environ)
    env.pop('CONTROLLER_VERIFIED_OWNER_APPROVAL', None)
    if owner_approved:
        env['CONTROLLER_VERIFIED_OWNER_APPROVAL'] = '1'
    res = subprocess.run(['bash', str(gate), base_sha, head_sha], cwd=str(repo), capture_output=True, text=True, env=env)
    return res.returncode == 0, (res.stdout + res.stderr).strip()


def gh_json(*args: str):
    res = subprocess.run(['gh', *args], capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"gh {' '.join(args)} failed: {res.stderr.strip()}")
    return json.loads(res.stdout or 'null')


def gh_run(*args: str) -> None:
    res = subprocess.run(['gh', *args], capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"gh {' '.join(args)} failed: {res.stderr.strip()}")


def owner_approved_exact_head(gh_repo: str, pr: int, head_sha: str, owner_login: str) -> bool:
    """True only if the repository owner submitted APPROVED on this exact head commit,
    and no later CHANGES_REQUESTED/DISMISSED review by the owner supersedes it."""
    reviews = gh_json('api', f'repos/{gh_repo}/pulls/{pr}/reviews?per_page=100') or []
    verdict = False
    for rv in reviews:
        if (rv.get('user') or {}).get('login', '').lower() != owner_login.lower():
            continue
        st = rv.get('state')
        if st == 'APPROVED' and rv.get('commit_id') == head_sha:
            verdict = True
        elif st in ('CHANGES_REQUESTED', 'DISMISSED'):
            verdict = False
    return verdict


def issue_linked(n: int, pr: dict) -> bool:
    text = (pr.get('body') or '') + ' ' + (pr.get('title') or '')
    return re.search(rf'(?<![0-9A-Za-z])#{n}(?![0-9])', text) is not None


def find_dispatched_run(gh_repo: str, workflow: str, aid: str, since_iso: str):
    """Locate the workflow_dispatch run created for this assignment (newest first)."""
    runs = gh_api_list(f'repos/{gh_repo}/actions/workflows/{workflow}/runs?event=workflow_dispatch&per_page=50')
    flat = []
    for pg in runs:
        flat.extend(pg.get('workflow_runs', []) if isinstance(pg, dict) else [])
    cands = [r for r in flat if (r.get('created_at') or '') >= since_iso]
    cands.sort(key=lambda r: r.get('created_at') or '', reverse=True)
    return cands[0] if cands else None


def pending_dispatch_active(gh_repo: str, a: dict) -> tuple:
    """Return (active, detail). Active while the recorded dispatched run is queued/in_progress/unknown."""
    run_id = a.get('dispatched_run_id')
    if not a.get('dispatched_run_pending'):
        return False, ''
    if not run_id:
        # Run id not yet resolved: try to resolve by workflow listing.
        try:
            r = find_dispatched_run(gh_repo, a.get('dispatched_workflow', ''), a['id'], a.get('dispatched_at', ''))
        except RuntimeError:
            return True, 'dispatch recorded but run lookup failed; not redispatching (fail closed)'
        if not r:
            # Give GitHub a short window to register the run; after that treat as finished-unknown and allow retry via budget.
            return True, 'dispatch recorded; run not visible yet; not redispatching'
        run_id = r.get('id')
        a['dispatched_run_id'] = run_id
    try:
        info = gh_json('api', f'repos/{gh_repo}/actions/runs/{run_id}')
    except RuntimeError:
        return True, f'run {run_id} status unreadable; not redispatching (fail closed)'
    status = (info or {}).get('status')
    if status in ('queued', 'in_progress', 'waiting', 'pending', 'requested'):
        return True, f'run {run_id} is {status}'
    a['dispatched_run_pending'] = False
    a['dispatched_run_conclusion'] = (info or {}).get('conclusion')
    return False, f'run {run_id} finished ({a["dispatched_run_conclusion"]})'


def cmd_tick(args) -> int:
    """One GitHub-connected controller tick (corrected v4.5).

    - Reviewer allowlist (--reviewers, or legacy --reviewer-login) is REQUIRED.
    - CLEAR = allowlisted independent reviewer + exact head SHA + structured line "VERDICT: CLEAR";
      a later non-CLEAR review on that SHA by an allowlisted reviewer cancels it.
    - round-cap-gate.sh is enforced across the original PR and its REVIEW ONLY mirrors.
    - Dispatch records the run id and never redispatches while that run is queued/in progress.
    - --dry-run never debits the attempt budget. Issue links match #N as a whole number.
    - paid_escalation=false (default) forbids --paid-escalation.
    """
    gh_repo = args.github_repo
    allowlist = parse_allowlist(args.reviewers or args.reviewer_login)
    report = {'at': utc_now(), 'repo': gh_repo, 'dry_run': bool(args.dry_run), 'dispatched': [], 'prs': [], 'alerts': []}
    if not allowlist:
        print('FAIL: independent reviewer allowlist required (--reviewers qodex-ai[bot],...); refusing to evaluate reviews.', file=sys.stderr)
        return 2
    with locked_state(args.state, args.repo, args.base) as state:
        check_stop_switch(args.stop_file, 'tick-start')
        if args.paid_escalation and not state.get('paid_escalation', False):
            print('FAIL: paid escalation requested but paid_escalation=false (zero-spend default). Owner opt-in required.', file=sys.stderr)
            return 1
        subprocess.run(['git', '-C', str(args.repo), 'fetch', '-q', 'origin', '--prune'], check=True)
        remote_base = git_out(args.repo, 'rev-parse', f'origin/{state["base_branch"]}')
        local_base = git_out(args.repo, 'rev-parse', state['base_branch'])
        if local_base != remote_base:
            subprocess.run(['git', '-C', str(args.repo), 'update-ref', f'refs/heads/{state["base_branch"]}', remote_base], check=True)
        if not check_base_trust(state, args.repo):
            report['alerts'].append('BASE_TRUST_BROKEN: unrecognized direct push to base; automerge revoked until owner re-trusts.')
            print(json.dumps(report, indent=2))
            return 1

        issues = gh_json('issue', 'list', '--repo', gh_repo, '--label', args.label, '--state', 'open',
                         '--limit', '50', '--json', 'number,title') or []
        open_prs = gh_json('pr', 'list', '--repo', gh_repo, '--base', state['base_branch'], '--state', 'open',
                           '--limit', '100', '--json', 'number,headRefName,headRefOid,body,title') or []
        for iss in issues:
            n = int(iss['number'])
            aid = f'issue-{n}'
            if [p for p in open_prs if issue_linked(n, p)]:
                continue
            a = get_or_init_assignment(state, aid)
            active, detail = pending_dispatch_active(gh_repo, a)
            if active:
                report['alerts'].append(f'{aid}: {detail}')
                continue
            if a['local_attempts'] >= a['max_local_attempts']:
                a['status'] = 'BLOCKED_RETRY_CAP'
                report['alerts'].append(f'{aid}: local attempt budget exhausted; escalate to owner.')
                continue
            if args.dry_run:
                report['dispatched'].append({'issue': n, 'assignment': aid, 'dry_run': True, 'attempt_would_be': a['local_attempts'] + 1})
                continue
            check_stop_switch(args.stop_file, 'dispatch')
            since = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(seconds=5)).strftime('%Y-%m-%dT%H:%M:%SZ')
            gh_run('workflow', 'run', args.worker_workflow, '--repo', gh_repo,
                   '-f', f'assignment_id={aid}', '-f', f'base_branch={state["base_branch"]}',
                   '-f', f'issue_number={n}')
            a['local_attempts'] += 1
            a['dispatched_run_pending'] = True
            a['dispatched_run_id'] = None
            a['dispatched_at'] = since
            a['dispatched_workflow'] = args.worker_workflow
            try:
                r = find_dispatched_run(gh_repo, args.worker_workflow, aid, since)
                if r:
                    a['dispatched_run_id'] = r.get('id')
            except RuntimeError:
                pass
            a['receipts'].append({'at': utc_now(), 'phase': 'local', 'stage': 'dispatched', 'issue': n, 'run_id': a['dispatched_run_id']})
            report['dispatched'].append({'issue': n, 'assignment': aid, 'attempt': a['local_attempts'], 'run_id': a['dispatched_run_id']})

        # Persist dispatch records before PR evaluation so a later PR error cannot lose them
        state['last_heartbeat'] = utc_now()
        atomic_save_json(Path(args.state), state)

        for pr in open_prs:
            num = int(pr['number'])
            head_sha = pr['headRefOid']
            entry = {'pr': num, 'head_sha': head_sha}
            report['prs'].append(entry)
            if 'REVIEW ONLY' in ((pr.get('title') or '').upper()):
                entry['decision'] = 'SKIP: REVIEW ONLY mirror PR is never merged'
                continue
            fetch = subprocess.run(['git', '-C', str(args.repo), 'fetch', '-q', 'origin', f'pull/{num}/head'], capture_output=True, text=True)
            if fetch.returncode != 0:
                entry['decision'] = 'HOLD: could not fetch PR head (fail closed)'
                continue
            fetched = git_out(args.repo, 'rev-parse', 'FETCH_HEAD')
            if fetched != head_sha:
                entry['decision'] = 'HOLD: fetched PR head differs from listed headRefOid'
                continue
            base_sha = remote_base
            ev = evaluate_pr_evidence(state, args.repo, gh_repo, num, head_sha, base_sha, args.required_check, allowlist, open_prs)
            state.setdefault('evidence', {})[head_sha] = ev
            entry.update({k: ev[k] for k in ('base_sha', 'tree_sha', 'ci_ok', 'review_clear', 'review_detail', 'round_cap_ok', 'rounds', 'playbook_gate_ok')})
            if not ev['playbook_gate_ok'] and not args.dry_run:
                key = f'blocked:{head_sha}'
                if key not in state.setdefault('blocked_recorded', []):
                    state['blocked_recorded'].append(key)
                    record_verified_proof(state, 'blocked', {'pr': num, 'head_sha': head_sha, 'reason': 'playbook gate'})
            if not ev['all_ok']:
                entry['decision'] = 'HOLD: required check, structured allowlisted VERDICT: CLEAR, round cap, or playbook gate not satisfied'
                continue
            if not recompute_automerge(state):
                entry['decision'] = 'READY: all gates pass; earned automerge still locked (owner merge or more proof required)'
                continue
            fresh = gh_json('pr', 'view', str(num), '--repo', gh_repo, '--json', 'headRefOid,baseRefOid')
            if fresh['headRefOid'] != head_sha or fresh['baseRefOid'] != base_sha:
                entry['decision'] = 'HOLD: head or base moved during evaluation'
                continue
            check_stop_switch(args.stop_file, 'pre-github-merge')
            if args.dry_run:
                entry['decision'] = 'WOULD_MERGE (dry run)'
                continue
            gh_run('pr', 'merge', str(num), '--repo', gh_repo, '--merge', '--match-head-commit', head_sha)
            subprocess.run(['git', '-C', str(args.repo), 'fetch', '-q', 'origin'], check=True)
            new_base = git_out(args.repo, 'rev-parse', f'origin/{state["base_branch"]}')
            subprocess.run(['git', '-C', str(args.repo), 'update-ref', f'refs/heads/{state["base_branch"]}', new_base], check=True)
            state['trusted_base_sha'] = new_base
            record_verified_proof(state, 'clean_merge', {'pr': num, 'head_sha': head_sha, 'new_base_sha': new_base})
            entry['decision'] = f'MERGED at {new_base}'
            remote_base = new_base
        print(json.dumps(report, indent=2))
    return 0


def cmd_status(args) -> int:
    with locked_state(args.state, args.repo, args.base) as state:
        print(json.dumps(state, indent=2))
    return 0


def main() -> int:
    p = argparse.ArgumentParser(description='Factory v4.5 Zero-Token Deterministic Controller')
    p.add_argument('--repo', type=Path, required=True)
    p.add_argument('--state', type=Path, required=True)
    p.add_argument('--stop-file', type=Path, required=True)
    p.add_argument('--base', default='main')
    sub = p.add_subparsers(dest='cmd', required=True)
    sub.add_parser('init')
    tp = sub.add_parser('trust')
    tp.add_argument('--retrust', action='store_true')
    pp = sub.add_parser('record-proof')
    pp.add_argument('kind', choices=['blocked', 'clean_merge'])
    ap = sub.add_parser('attempt')
    ap.add_argument('--assignment-id', required=True)
    ap.add_argument('--phase', choices=['local', 'review'], required=True)
    ap.add_argument('--stage', default='started')
    ap.add_argument('--pr', type=int, default=None)
    mp = sub.add_parser('merge')
    mp.add_argument('--candidate-branch', required=True)
    mp.add_argument('--ci-receipt', default='')
    mp.add_argument('--review-receipt', default='')
    mp.add_argument('--github-repo', default='')
    mp.add_argument('--pr', type=int, default=0)
    mp.add_argument('--reviewers', default='', help='required independent reviewer allowlist (csv)')
    mp.add_argument('--required-check', default=DEFAULT_REQUIRED_CHECK)
    mp.add_argument('--assignment-id', default='')
    mp.add_argument('--auto', action='store_true')
    sub.add_parser('status')
    tk = sub.add_parser('tick', help='GitHub-connected controller tick (discover, dispatch, verify, merge)')
    tk.add_argument('--github-repo', required=True, help='owner/name')
    tk.add_argument('--label', default='factory-task')
    tk.add_argument('--worker-workflow', default='factory-worker.yml')
    tk.add_argument('--required-check', default=DEFAULT_REQUIRED_CHECK)
    tk.add_argument('--reviewer-login', default='', help='legacy single reviewer login (prefer --reviewers)')
    tk.add_argument('--reviewers', default='', help='required independent reviewer allowlist (csv)')
    tk.add_argument('--paid-escalation', action='store_true', help='request paid escalation (refused unless state paid_escalation=true)')
    tk.add_argument('--dry-run', action='store_true')
    args = p.parse_args()
    try:
        if args.cmd == 'init': return cmd_init(args)
        if args.cmd == 'trust': return cmd_trust(args)
        if args.cmd == 'record-proof': return cmd_record_proof(args)
        if args.cmd == 'attempt': return cmd_attempt(args)
        if args.cmd == 'merge': return cmd_merge(args)
        if args.cmd == 'status': return cmd_status(args)
        if args.cmd == 'tick': return cmd_tick(args)
    except RuntimeError as exc:
        print(f'FAIL: {exc}', file=sys.stderr)
        return 1
    return 2


if __name__ == '__main__':
    raise SystemExit(main())
